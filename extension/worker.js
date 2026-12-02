const host = 'com.bravespacepip.player';
let session;
let starting = false;
const commands = new Set(['ready', 'ack', 'toggle', 'back-10', 'forward-10']);
const title = 'Start or stop floating YouTube video';

async function toggleYouTubeCaptions() {
  const player = document.getElementById('movie_player');
  const button = player?.querySelector('.ytp-subtitles-button');
  if (!button || button.disabled || button.getAttribute('aria-disabled') === 'true') return;
  const pressed = button.getAttribute('aria-pressed');
  if (typeof player.toggleSubtitles === 'function') {
    try {
      player.toggleSubtitles();
    } catch {
      button.click();
      return;
    }
    // The YouTube player can expose a stub while it is rebuilding its controls.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const liveButton = player.querySelector('.ytp-subtitles-button');
    if (liveButton?.getAttribute('aria-pressed') === pressed) liveButton.click();
  } else {
    button.click();
  }
}

async function badge(text, tooltip = title) {
  await Promise.all([chrome.action.setBadgeText({ text }), chrome.action.setTitle({ title: tooltip })]);
}

function stop(current, error) {
  if (session !== current) return;
  session = undefined;
  clearTimeout(current.timeout);
  current.native.disconnect();
  current.source?.disconnect();
  current.keepalive?.disconnect();
  void badge(error ? 'ERR' : '', error || title);
}

chrome.action.onClicked.addListener(async (tab) => {
  if (starting) return;
  if (session) {
    stop(session);
    return;
  }
  if (!tab.url?.startsWith('https://www.youtube.com/watch?')) {
    await badge('ERR', 'Open a YouTube watch page first.');
    return;
  }

  starting = true;
  let current;
  try {
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    if (!contexts.length) {
      await chrome.offscreen.createDocument({
        url: 'capture.html', reasons: ['USER_MEDIA'],
        justification: 'Keep Brave rendering the selected YouTube tab while it is in the background.'
      });
    }
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
    const native = chrome.runtime.connectNative(host);
    current = { tabId: tab.id, native };
    session = current;
    current.timeout = setTimeout(() => stop(current, 'No video frames arrived from the YouTube tab.'), 8000);
    native.onDisconnect.addListener(() => {
      const error = chrome.runtime.lastError?.message;
      stop(current, current.playing ? undefined : error || 'The Mac helper exited during startup.');
    });
    native.onMessage.addListener((message) => {
      if (session !== current) return;
      if (message.type === 'captions') {
        void chrome.scripting.executeScript({
          target: { tabId: current.tabId },
          world: 'MAIN',
          func: toggleYouTubeCaptions
        }).catch((error) => console.warn('Could not toggle YouTube captions:', error));
        return;
      }
      if (!commands.has(message.type)) return;
      if (message.type === 'ready') current.ready = true;
      if (message.type === 'ack' && !current.playing) {
        current.playing = true;
        clearTimeout(current.timeout);
        void badge('ON', 'Stop floating YouTube video');
      }
      current.source?.postMessage(message);
    });

    const response = await chrome.runtime.sendMessage({ type: 'keep-tab-active', streamId });
    if (!response?.ok) throw new Error(response?.error || 'Could not keep the YouTube tab active.');
    if (session !== current) return;
    const [result] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['source.js'] });
    if (!result.result) throw new Error('Start playing a YouTube video first.');
  } catch (error) {
    if (current) stop(current, error.message);
    else await badge('ERR', error.message);
  } finally {
    starting = false;
  }
});

chrome.runtime.onConnect.addListener((port) => {
  const current = session;
  const source = port.name === 'youtube-video' && port.sender?.tab?.id === current?.tabId;
  const keepalive = port.name === 'tab-keepalive' && port.sender?.url === chrome.runtime.getURL('capture.html');
  if (!current || (!source && !keepalive)) {
    port.disconnect();
    return;
  }
  if (source) {
    current.source = port;
    if (current.ready) port.postMessage({ type: 'ready' });
    port.onMessage.addListener((message) => {
      if (session !== current) return;
      if (message.type === 'frame' || message.type === 'state') current.native.postMessage(message);
      if (message.type === 'ended') stop(current, message.error);
    });
  } else {
    current.keepalive = port;
  }
  port.onDisconnect.addListener(() => stop(current));
});

chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (session?.tabId === tabId && (change.status === 'loading' || change.url)) stop(session);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (session?.tabId === tabId) stop(session);
});
