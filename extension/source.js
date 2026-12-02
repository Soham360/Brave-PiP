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
  let reportedState;
  const captionButton = () => document.querySelector('#movie_player .ytp-subtitles-button');
  let observedButton = null;
  let redrawCaptions = false;
  const captionObserver = new MutationObserver(() => {
    reportState();
    if (video.paused && video.readyState >= 2) {
      redrawCaptions = true;
      paintFrame();
    }
  });

  function observeCaptionButton() {
    const button = captionButton();
    if (button !== observedButton) {
      captionObserver.disconnect();
      observedButton = button;
      if (button) {
        captionObserver.observe(button, { attributes: true, attributeFilter: ['aria-pressed', 'aria-disabled'] });
      }
    }
    return button;
  }

  function reportState() {
    if (!active || !ready) return;
    const paused = video.paused;
    const ccButton = observeCaptionButton();
    const captionsAvailable = Boolean(ccButton && !ccButton.disabled && ccButton.getAttribute('aria-disabled') !== 'true');
    const captions = ccButton?.getAttribute('aria-pressed') === 'true';
    const key = `${paused}/${captions}/${captionsAvailable}`;
    if (key === reportedState) return;
    reportedState = key;
    port.postMessage({ type: 'state', paused, captions, captionsAvailable });
  }

  function drawCaptions(width, height) {
    if (observedButton?.getAttribute('aria-pressed') !== 'true') return;
    const windows = document.querySelectorAll('#movie_player .caption-window');
    const text = Array.from(windows, (window) => window.innerText.trim()).filter(Boolean).join('\n');
    if (!text) return;

    const fontSize = Math.max(10, Math.round(Math.min(height * 0.055, width * 0.075)));
    const padding = Math.ceil(fontSize / 4);
    const lineHeight = Math.ceil(fontSize * 1.35);
    context.font = `${fontSize}px system-ui`;
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    const lines = [];
    for (const paragraph of text.split('\n')) {
      let line = '';
      for (const word of paragraph.trim().split(/\s+/)) {
        const next = line ? `${line} ${word}` : word;
        if (line && context.measureText(next).width > width * 0.9) {
          lines.push(line);
          line = word;
        } else {
          line = next;
        }
      }
      if (line) lines.push(line);
    }
    const visible = lines.slice(-Math.max(1, Math.floor(height * 0.4 / lineHeight)));
    visible.forEach((line, index) => {
      const y = height * 0.94 - (visible.length - index) * lineHeight;
      const box = Math.min(width * 0.94, context.measureText(line).width + padding * 2);
      context.fillStyle = 'rgba(0, 0, 0, 0.8)';
      context.fillRect((width - box) / 2, y, box, lineHeight);
      context.fillStyle = '#fff';
      context.fillText(line, width / 2, y + lineHeight / 2, box - padding * 2);
    });
  }

  function fail(error) {
    if (active) port.postMessage({ type: 'ended', error: error.message });
  }

  function frame() {
    if (!active) return;
    callback = video.requestVideoFrameCallback(frame);
    reportState();
    paintFrame();
  }

  function paintFrame() {
    if (!active || !ready || encoding || pending >= 2 || !video.videoWidth) return;
    const scale = Math.min(1, 960 / video.videoWidth, 540 / video.videoHeight);
    const width = Math.max(1, Math.round(video.videoWidth * scale));
    const height = Math.max(1, Math.round(video.videoHeight * scale));
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;

    redrawCaptions = false;
    encoding = true;
    try {
      context.drawImage(video, 0, 0, width, height);
      drawCaptions(width, height);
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
          if (video.readyState >= 2) paintFrame();
          break;
        case 'ack':
          pending = Math.max(0, pending - 1);
          if (redrawCaptions) paintFrame();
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
    captionObserver.disconnect();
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
