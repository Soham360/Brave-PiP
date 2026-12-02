const host = 'com.bravespacepip.player';
let session;
let busy = false;
let creatingDocument;

function measurePlayer() {
  if (location.origin !== 'https://www.youtube.com' || location.pathname !== '/watch') return null;
  const video = document.querySelector('#movie_player video');
  if (!video || !video.videoWidth) return null;
  const box = video.getBoundingClientRect();
  // YouTube may fit the actual image inside a larger, letterboxed video element.
  const scale = Math.min(box.width / video.videoWidth, box.height / video.videoHeight);
  const width = video.videoWidth * scale;
  const height = video.videoHeight * scale;
  const left = box.left + (box.width - width) / 2;
  const top = box.top + (box.height - height) / 2;
  if (!width || left < -1 || top < -1 ||
      left + width > innerWidth + 1 || top + height > innerHeight + 1) return null;
  return { x: left / innerWidth, y: top / innerHeight,
    width: width / innerWidth, height: height / innerHeight };
}

async function readCrop(tabId) {
  const [result] = await chrome.scripting.executeScript({ target: { tabId }, func: measurePlayer });
  return result.result;
}

async function badge(text, title) {
  await Promise.all([chrome.action.setBadgeText({ text }), chrome.action.setTitle({ title })]);
}

function stop(current, error) {
  if (session !== current) return;
  session = undefined;
  current.native.disconnect();
  current.camera?.disconnect();
  void badge(error ? 'ERR' : '', error || 'Start or stop floating YouTube video');
}

async function ensureDocument() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (contexts.length) return;
  creatingDocument ??= chrome.offscreen.createDocument({
    url: 'capture.html', reasons: ['USER_MEDIA'],
    justification: 'Capture video from the YouTube tab selected by the user.'
  }).finally(() => { creatingDocument = undefined; });
  await creatingDocument;
}

chrome.action.onClicked.addListener(async (tab) => {
  if (busy) return;
  if (session) {
    stop(session);
    return;
  }

  busy = true;
  let current;
  try {
    const crop = await readCrop(tab.id).catch(() => null);
    if (!crop) throw new Error('Play a YouTube video and make the entire player visible first.');
    await ensureDocument();
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
    const native = chrome.runtime.connectNative(host);
    current = { tabId: tab.id, native };
    session = current;
    native.onDisconnect.addListener(() => {
      const error = chrome.runtime.lastError?.message;
      stop(current, current.playing ? undefined : error || 'The Mac helper exited during startup.');
    });
    native.onMessage.addListener((message) => {
      if (session !== current) return;
      if (message.type === 'ready') {
        current.ready = true;
      }
      if (message.type === 'ack' && !current.playing) {
        current.playing = true;
        void badge('ON', 'Stop floating YouTube video');
      }
      current.camera?.postMessage(message);
    });
    const response = await chrome.runtime.sendMessage({ type: 'start-capture', streamId, crop });
    if (!response?.ok) throw new Error(response?.error || 'Could not start capturing the tab.');
  } catch (error) {
    if (current) stop(current, error.message);
    else await badge('ERR', error.message);
  } finally {
    busy = false;
  }
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'capture' || port.sender?.url !== chrome.runtime.getURL('capture.html') || !session) {
    port.disconnect();
    return;
  }
  const current = session;
  current.camera = port;
  if (current.ready) port.postMessage({ type: 'ready' });
  port.onMessage.addListener(async (message) => {
    if (session !== current) return;
    if (message.type === 'frame') current.native.postMessage(message);
    if (message.type === 'crop') {
      const crop = await readCrop(current.tabId).catch(() => null);
      if (session === current) {
        if (crop) port.postMessage({ type: 'crop', crop });
        else stop(current, 'The YouTube player is no longer fully visible.');
      }
    }
    if (message.type === 'ended') stop(current, message.error);
  });
  port.onDisconnect.addListener(() => stop(current));
});

chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (session?.tabId === tabId && (change.status === 'loading' || change.url)) stop(session);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (session?.tabId === tabId) stop(session);
});
