(() => {
  const video = document.querySelector('#movie_player video');
  if (!video?.videoWidth) return;

  const port = chrome.runtime.connect({ name: 'youtube-video' });
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d', { alpha: false });
  let active = true;
  let ready = false;
  let encoding = false;
  let pending = 0;
  let callback;
  let reportedPaused;

  function reportState() {
    if (!active || reportedPaused === video.paused) return;
    reportedPaused = video.paused;
    port.postMessage({ type: 'state', paused: video.paused });
  }

  function fail(error) {
    if (active) port.postMessage({ type: 'ended', error: error.message });
  }

  function frame() {
    if (!active) return;
    callback = video.requestVideoFrameCallback(frame);
    if (!ready || encoding || pending >= 2 || !video.videoWidth) return;
    const scale = Math.min(1, 960 / video.videoWidth, 540 / video.videoHeight);
    const width = Math.max(1, Math.round(video.videoWidth * scale));
    const height = Math.max(1, Math.round(video.videoHeight * scale));
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;

    encoding = true;
    try {
      context.drawImage(video, 0, 0, width, height);
      canvas.toBlob((blob) => {
        if (!active) return;
        if (!blob) {
          encoding = false;
          fail(new Error('Could not encode the YouTube video frame.'));
          return;
        }
        const reader = new FileReader();
        reader.onload = () => {
          encoding = false;
          if (!active) return;
          pending++;
          port.postMessage({ type: 'frame', jpeg: reader.result.split(',')[1] });
        };
        reader.onerror = () => fail(new Error('Could not read the encoded frame.'));
        reader.readAsDataURL(blob);
      }, 'image/jpeg', 0.72);
    } catch {
      fail(new Error('Brave could not capture pixels from this video.'));
    }
  }

  port.onMessage.addListener(async (message) => {
    try {
      switch (message.type) {
        case 'ready':
          ready = true;
          reportState();
          if (video.readyState >= 2) {
            video.cancelVideoFrameCallback(callback);
            frame();
          }
          break;
        case 'ack':
          pending = Math.max(0, pending - 1);
          break;
        case 'toggle':
          if (video.paused) await video.play();
          else video.pause();
          reportState();
          break;
        case 'back-10':
        case 'forward-10': {
          const offset = message.type === 'back-10' ? -10 : 10;
          video.currentTime = Math.max(0, Math.min(video.duration || Infinity, video.currentTime + offset));
          break;
        }
      }
    } catch (error) {
      if (active) console.warn('Brave Space PiP playback:', error);
      reportState();
    }
  });
  port.onDisconnect.addListener(() => {
    active = false;
    video.cancelVideoFrameCallback(callback);
    video.removeEventListener('play', reportState);
    video.removeEventListener('pause', reportState);
    video.removeEventListener('ended', reportState);
  });
  video.addEventListener('play', reportState);
  video.addEventListener('pause', reportState);
  video.addEventListener('ended', reportState);
  callback = video.requestVideoFrameCallback(frame);
  return true;
})();
