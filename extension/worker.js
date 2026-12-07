// This background script connects the selected tab to the small Mac app.
const host = 'com.bravespacepip.player';
let session;
let creatingOffscreen;
const commands = new Set(['ack', 'toggle', 'back-10', 'forward-10']);
const title = 'Start or stop floating video';

function showSetup(reason) {
  return chrome.tabs.create({ url: chrome.runtime.getURL('setup.html') + reason });
}

function helperNeedsSetup(current, reason, error) {
  stop(current, error);
  void showSetup(reason).catch(() => {});
}

// Click YouTube’s own captions button so its settings and our overlay stay in sync.
function toggleYouTubeCaptions() {
  if (location.origin !== 'https://www.youtube.com' || location.pathname !== '/watch') return;
  const button = document.querySelector('#movie_player .ytp-subtitles-button');
  if (button && !button.disabled && button.getAttribute('aria-disabled') !== 'true') button.click();
}

// Brave needs a hidden page to hold the tab capture open. Reuse it between videos.
async function ensureOffscreen() {
  creatingOffscreen ??= (async () => {
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    if (!contexts.length) {
      await chrome.offscreen.createDocument({
        url: 'capture.html', reasons: ['USER_MEDIA'],
        justification: 'Keep Brave rendering the selected video tab while it is in the background.'
      });
    }
  })().finally(() => { creatingOffscreen = undefined; });
  await creatingOffscreen;
}

async function badge(text, tooltip = title) {
  await Promise.all([chrome.action.setBadgeText({ text }), chrome.action.setTitle({ title: tooltip })]);
}

// One cleanup path closes every connection, even if setup only got halfway through.
function stop(current, error) {
  if (session !== current) return;
  session = undefined;
  clearTimeout(current.timeout);
  clearTimeout(current.ackTimeout);
  current.finishHandshake?.(false);
  current.native?.disconnect();
  current.source?.disconnect();
  current.keepalive?.disconnect();
  void badge(error ? 'ERR' : '', error || title);
}

chrome.action.onClicked.addListener(async (tab) => {
  if (session) {
    stop(session);
    return;
  }
  const { webVideoCaptureConsent, automaticPiP } = await chrome.storage.local.get(['webVideoCaptureConsent', 'automaticPiP']);
  if (webVideoCaptureConsent !== true) {
    await showSetup('');
    return;
  }
  if (session) return;

  const page = tab.url ? new URL(tab.url) : null;
  if (!Number.isInteger(tab.id) || page?.protocol !== 'https:') {
    await badge('ERR', 'Open an HTTPS page with a video first.');
    return;
  }

  // Remember which tab owns the window so controls never affect another video.
  const current = { tabId: tab.id, automatic: automaticPiP === true, pendingFrames: 0, origin: page.origin, youtube: page.origin === 'https://www.youtube.com' && page.pathname === '/watch', id: crypto.randomUUID() };
  session = current;
  try {
    const native = chrome.runtime.connectNative(host);
    current.native = native;
    const handshake = new Promise((resolve) => { current.finishHandshake = resolve; });
    current.timeout = setTimeout(() => {
      helperNeedsSetup(current, '?helper=unavailable', 'The Mac helper did not respond.');
    }, 5000);
    native.onDisconnect.addListener(() => {
      const error = chrome.runtime.lastError?.message;
      if (session !== current) return;
      if (!current.ready) {
        helperNeedsSetup(current, '?helper=unavailable', 'Install or update the Mac helper.');
      } else {
        stop(current, error || 'The Mac helper closed unexpectedly.');
      }
    });
    native.onMessage.addListener((message) => {
      if (session !== current) return;
      if (message.type === 'ready' && !current.ready) {
        if (message.protocolVersion !== '1' || (current.automatic && message.visibilityControl !== '1')) {
          helperNeedsSetup(current, '?helper=update', 'Update the Mac helper.');
        } else {
          current.ready = true;
          if (current.automatic) {
            current.visible = false;
            native.postMessage({ type: 'visibility', visible: false });
          }
          current.finishHandshake(true);
        }
        return;
      }
      if (!current.ready) return;
      if (message.type === 'closed') {
        stop(current);
        return;
      }
      if (message.type === 'return-to-tab') {
        if (current.returning) return;
        current.returning = true;
        // Use the tab’s current window in case it was moved after starting PiP.
        void chrome.tabs.update(current.tabId, { active: true })
          .then((tab) => chrome.windows.update(tab.windowId, { focused: true }))
          .then(() => stop(current), () => stop(current, 'Could not return to the selected tab.'));
        return;
      }
      if (message.type === 'captions') {
        if (!current.youtube) return;
        void chrome.scripting.executeScript({
          target: { tabId: current.tabId },
          world: 'MAIN',
          func: toggleYouTubeCaptions
        }).catch((error) => console.warn('Could not toggle YouTube captions:', error));
        return;
      }
      if (!commands.has(message.type)) return;
      if (message.type === 'ack') {
        current.pendingFrames = Math.max(0, current.pendingFrames - 1);
        clearTimeout(current.ackTimeout);
        current.ackTimeout = undefined;
        if (current.pendingFrames) watchForAck(current);
        if (!current.playing) {
          current.playing = true;
          clearTimeout(current.timeout);
          if (current.automatic) void refreshVisibility();
          else void badge('ON', 'Stop floating video');
        }
      }
      current.source?.postMessage(message);
    });

    if (!await handshake || session !== current) return;
    clearTimeout(current.timeout);
    current.timeout = setTimeout(() => stop(current, 'No video frames arrived from the selected tab.'), 10000);
    await ensureOffscreen();
    if (session !== current) return;
    // Older Chromium builds use this capture size to lay out full-screen web videos.
    const [{ result: display }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id }, func: () => ({ width: screen.width, height: screen.height })
    });
    if (session !== current) return;
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
    if (session !== current) return;

    // The capture keeps the tab drawing when another app is in front.
    // A separate script reads the actual video frames.
    const response = await chrome.runtime.sendMessage({ type: 'keep-tab-active', streamId, id: current.id, display });
    if (session !== current) return;
    if (!response?.ok) throw new Error(response?.error || 'Could not keep the selected tab active.');
    const [result] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['source.js'] });
    if (!result?.result) throw new Error('Start playing a visible video on this page, then try again.');
  } catch (error) {
    if (session !== current) return;
    if (!current.ready) helperNeedsSetup(current, '?helper=unavailable', 'Install or update the Mac helper.');
    else stop(current, error.message);
  }
});

// The Mac app confirms each frame. If it stops replying, close the frozen player.
function watchForAck(current) {
  current.ackTimeout ??= setTimeout(() => stop(current, 'The Mac helper stopped responding to video frames.'), 5000);
}

// Accept connections from the selected page and this session’s hidden page.
chrome.runtime.onConnect.addListener((port) => {
  const current = session;
  const source = current?.native && port.name === 'web-video' && port.sender?.tab?.id === current.tabId &&
    port.sender?.frameId === 0 && port.sender.origin === current.origin && !current?.source;
  const keepalive = port.name === `tab-keepalive:${current?.id}` && port.sender?.url === chrome.runtime.getURL('capture.html') &&
    !current?.keepalive;
  if (!current || (!source && !keepalive)) {
    port.disconnect();
    return;
  }
  if (source) {
    current.source = port;
    if (current.ready) port.postMessage({ type: 'ready' });
    port.onMessage.addListener((message) => {
      if (session !== current) return;
      if (message.type === 'frame') {
        if (typeof message.jpeg !== 'string' || message.jpeg.length > 520000 || current.pendingFrames >= 2) {
          stop(current, 'The video sent an invalid frame.');
          return;
        }
        current.pendingFrames++;
        watchForAck(current);
        current.native.postMessage({ type: 'frame', jpeg: message.jpeg });
      }
      if (message.type === 'state') {
        current.native.postMessage({
          type: 'state', paused: message.paused === true,
          captions: message.captions === true, captionsAvailable: message.captionsAvailable === true
        });
      }
      if (message.type === 'ended') stop(current, message.error);
    });
  } else {
    current.keepalive = port;
  }
  port.onDisconnect.addListener(() => stop(current));
});

// Stop when the original page changes or closes so the next page is never copied by accident.
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (session?.tabId === tabId && (change.status === 'loading' || change.url)) stop(session);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (session?.tabId === tabId) stop(session);
});

// Auto mode keeps the selected session ready while the source tab is in front.
async function refreshVisibility(windowId) {
  const current = session;
  if (!current?.automatic || !current.ready) return;
  const revision = (current.focusRevision || 0) + 1;
  current.focusRevision = revision;
  try {
    const window = windowId === chrome.windows.WINDOW_ID_NONE
      ? null : await chrome.windows.getLastFocused();
    const [tab] = window?.focused
      ? await chrome.tabs.query({ active: true, windowId: window.id }) : [];
    if (session !== current || revision !== current.focusRevision) return;
    const visible = tab?.id !== current.tabId;
    if (current.visible !== visible) {
      current.visible = visible;
      current.native.postMessage({ type: 'visibility', visible });
    }
    if (current.playing) {
      await badge(visible ? 'ON' : 'AUTO', visible ? 'Stop floating video' : 'Auto PiP is ready. Click to stop.');
    }
  } catch {
    // Focus information can briefly disappear while a browser window closes.
  }
}

chrome.tabs.onActivated.addListener(() => void refreshVisibility());
chrome.windows.onFocusChanged.addListener((windowId) => void refreshVisibility(windowId));
