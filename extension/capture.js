chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || message.type !== 'keep-tab-active') return;
  const port = chrome.runtime.connect({ name: 'tab-keepalive' });
  let disconnected = false;
  let stream;
  port.onDisconnect.addListener(() => {
    disconnected = true;
    stream?.getTracks().forEach((track) => track.stop());
  });
  navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { mandatory: {
      chromeMediaSource: 'tab', chromeMediaSourceId: message.streamId,
      maxWidth: 320, maxHeight: 240, maxFrameRate: 5
    } }
  }).then((result) => {
    stream = result;
    if (disconnected) stream.getTracks().forEach((track) => track.stop());
    else stream.getVideoTracks()[0].onended = () => port.disconnect();
    reply({ ok: !disconnected });
  }, (error) => {
    reply({ error: error.message });
    port.disconnect();
  });
  return true;
});
