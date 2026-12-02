// Seek means move to a new point in the video.
function seekVideo(video, offset) {
  const direction = offset < 0 ? -1 : 1;
  const target = video.currentTime + offset;
  const ranges = video.seekable;
  if (!ranges.length) {
    if (Number.isFinite(video.duration)) {
      video.currentTime = Math.max(0, Math.min(video.duration, target));
    }
    return;
  }

  // Live streams can have gaps. In a gap, jump to the next playable point in that direction.
  for (let index = direction > 0 ? 0 : ranges.length - 1;
       index >= 0 && index < ranges.length; index += direction) {
    const start = ranges.start(index);
    const end = ranges.end(index);
    if (direction > 0 ? target <= end : target >= start) {
      video.currentTime = Math.max(start, Math.min(end, target));
      return;
    }
  }
  video.currentTime = direction > 0 ? ranges.end(ranges.length - 1) : ranges.start(0);
}

// This script runs inside the selected YouTube tab.
;(() => {
  const video = document.querySelector('#movie_player video');
  if (!video?.videoWidth || !video.requestVideoFrameCallback) return;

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
  let captionsEnabled = false;
  let redrawCaptions = false;
  const captionObserver = new MutationObserver(() => {
    reportState();
    if (video.paused && video.readyState >= 2) {
      redrawCaptions = true;
      paintFrame();
    }
  });

  // YouTube can replace its controls while a video plays. Watch whichever button is current.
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

  // Tell the Mac player when a button needs to change its label or appearance.
  function reportState() {
    if (!active || !ready) return;
    const paused = video.paused;
    const ccButton = observeCaptionButton();
    const captionsAvailable = Boolean(ccButton && !ccButton.disabled && ccButton.getAttribute('aria-disabled') !== 'true');
    const captions = ccButton?.getAttribute('aria-pressed') === 'true';
    captionsEnabled = captions;
    const key = `${paused}/${captions}/${captionsAvailable}`;
    if (key === reportedState) return;
    reportedState = key;
    port.postMessage({ type: 'state', paused, captions, captionsAvailable });
  }

  // Captions sit on top of the web video. Draw the words into our copy of the picture.
  function drawCaptions(width, height) {
    if (!captionsEnabled) return;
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

  // A paused video can still gain or lose captions, so watch for text changes too.
  const playerObserver = new MutationObserver((changes) => {
    if (!video.isConnected) fail(new Error('YouTube replaced the source player. Restart Picture-in-Picture.'));
    else if (captionsEnabled && video.paused && video.readyState >= 2 &&
        changes.some(({ target }) => (target.parentElement?.closest('.ytp-caption-window-container') ||
                                       target.closest?.('.ytp-caption-window-container')))) {
      redrawCaptions = true;
      paintFrame();
    }
  });
  const player = video.closest('#movie_player');
  if (player) playerObserver.observe(player, { childList: true, subtree: true, characterData: true });

  // Wait for each new picture from the video instead of asking for frames on a fixed timer.
  function frame() {
    if (!active) return;
    callback = video.requestVideoFrameCallback(frame);
    reportState();
    paintFrame();
  }

  // Keep at most two pictures waiting for the Mac app so it can skip ahead if it falls behind.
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
        // Send the compressed picture as text because the browser connection carries JSON.
        const reader = new FileReader();
        reader.onload = () => {
          encoding = false;
          if (!active) return;
          const jpeg = reader.result.split(',')[1];
          if (!jpeg || jpeg.length > 520000) {
            fail(new Error('The encoded frame exceeded the Mac helper’s size limit.'));
            return;
          }
          pending++;
          port.postMessage({ type: 'frame', jpeg });
        };
        reader.onerror = () => fail(new Error('Could not read the encoded frame.'));
        reader.readAsDataURL(blob);
      }, 'image/jpeg', 0.72);
    } catch {
      fail(new Error('Brave could not capture pixels from this video.'));
    }
  }

  // Buttons in the floating window control the same video that is playing in Brave.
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
          seekVideo(video, offset);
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
    playerObserver.disconnect();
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
