let active;

async function start({ streamId, crop }) {
  if (active) throw new Error('A capture is already running.');
  const port = chrome.runtime.connect({ name: 'capture' });
  const video = document.createElement('video');
  video.muted = true;
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  let stream;
  let closed = false;
  let ready = false;
  let sentAt = null;
  let frameTimer;
  let cropTimer;

  function close() {
    if (closed) return;
    closed = true;
    active = undefined;
    clearInterval(frameTimer);
    clearInterval(cropTimer);
    stream?.getTracks().forEach((track) => track.stop());
    video.srcObject = null;
    port.disconnect();
  }

  active = close;
  port.onDisconnect.addListener(close);
  port.onMessage.addListener((message) => {
    if (message.type === 'ready') ready = true;
    if (message.type === 'ack') sentAt = null;
    if (message.type === 'crop') crop = message.crop;
  });

  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId }
      }
    });
    if (closed) {
      stream.getTracks().forEach((track) => track.stop());
      throw new Error('Capture stopped during startup.');
    }
    stream.getVideoTracks()[0].addEventListener('ended', () => {
      if (!closed) port.postMessage({ type: 'ended' });
      close();
    }, { once: true });
    video.srcObject = stream;
    await video.play();
    if (closed) return;

    cropTimer = setInterval(() => {
      if (sentAt !== null && performance.now() - sentAt > 5000) {
        port.postMessage({ type: 'ended', error: 'The Mac helper stopped responding.' });
        close();
        return;
      }
      port.postMessage({ type: 'crop' });
    }, 500);
    frameTimer = setInterval(() => {
      if (!ready || sentAt !== null || video.readyState < 2) return;
      const sourceWidth = crop.width * video.videoWidth;
      const sourceHeight = crop.height * video.videoHeight;
      const scale = Math.min(1, 640 / sourceWidth, 480 / sourceHeight);
      const width = Math.max(1, Math.round(sourceWidth * scale));
      const height = Math.max(1, Math.round(sourceHeight * scale));
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      context.drawImage(video, crop.x * video.videoWidth, crop.y * video.videoHeight,
        sourceWidth, sourceHeight, 0, 0, width, height);
      // shortcut: JPEG frames at 24 fps keep the local protocol simple, upgrade for higher fidelity.
      const jpeg = canvas.toDataURL('image/jpeg', 0.65).split(',')[1];
      if (!jpeg) return;
      sentAt = performance.now();
      port.postMessage({ type: 'frame', jpeg });
    }, 1000 / 24);
  } catch (error) {
    if (!closed) port.postMessage({ type: 'ended', error: error.message });
    close();
    throw error;
  }
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || message.type !== 'start-capture') return;
  start(message).then(() => reply({ ok: true }), (error) => reply({ error: error.message }));
  return true;
});
