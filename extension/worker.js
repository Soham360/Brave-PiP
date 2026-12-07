// This background script connects the selected tab to the small Mac app.
const host = 'com.bravespacepip.player';
let session;
let creatingOffscreen;
let statusMessage = "";
const commands = new Set(['ack', 'toggle', 'back-10', 'forward-10']);
const title = 'Start or stop floating video';

async function openBrowserPiP(tabId) {
  try {
    const [injection] = await chrome.scripting.executeScript({
      target: { tabId }, files: ['video.js', 'browser-pip.js']
    });
    if (!injection?.result?.ok) throw new Error(injection?.result?.error || 'Browser PiP could not start.');
    await badge('');
    return injection.result;
  } catch (error) {
    await badge('ERR', error.message);
    return { error: error.message };
  }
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

function releaseKeepalive(current) {
  const port = current.keepalive;
  current.keepalive = undefined;
  port?.disconnect();
}

async function startKeepalive(current) {
  await ensureOffscreen();
  if (session !== current || (current.automatic && !current.visible)) return;
  const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: current.tabId });
  if (session !== current || (current.automatic && !current.visible)) return;
  const response = await chrome.runtime.sendMessage({
    type: 'keep-tab-active', streamId, id: current.id, display: current.display
  });
  if (session !== current || (current.automatic && !current.visible)) return;
  if (!response?.ok) throw new Error(response?.error || 'Could not keep the selected tab active.');
}

async function badge(text, tooltip = title) {
  statusMessage = text === 'ERR' ? tooltip : '';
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
  releaseKeepalive(current);
  void badge(error ? 'ERR' : '', error || title);
}

async function togglePiP(tab, { mode, choice, automatic }) {
  if (session) {
    stop(session);
    if (mode !== 'browser') return;
  }
  const page = tab.url ? new URL(tab.url) : null;
  if (!Number.isInteger(tab.id) || page?.protocol !== 'https:') {
    await badge('ERR', 'Open an HTTPS page with a video first.');
    return { error: statusMessage };
  }

  async function prepareChoice() {
    if (choice) {
      const [selection] = await chrome.scripting.executeScript({
        target: { tabId: tab.id }, func: (id) => {
          globalThis.spacePiPChoice = globalThis.spacePiPVideos?.get(id);
          return !id || Boolean(globalThis.spacePiPChoice?.isConnected);
        }, args: [choice]
      });
      if (choice && !selection?.result) return { error: 'The video changed. Reopen the menu to pick it again.' };
    }
    return null;
  }

  if (mode === 'browser') return (await prepareChoice()) || openBrowserPiP(tab.id);

  await chrome.storage.local.set({ webVideoCaptureConsent: true, automaticPiP: automatic });
  if (session) return;

  // Remember which tab owns the window so controls never affect another video.
  const current = { tabId: tab.id, automatic: automatic === true, pendingFrames: 0, origin: page.origin, youtube: page.origin === 'https://www.youtube.com' && page.pathname === '/watch', id: crypto.randomUUID() };
  session = current;
  try {
    const native = chrome.runtime.connectNative(host);
    current.native = native;
    const handshake = new Promise((resolve) => { current.finishHandshake = resolve; });
    current.timeout = setTimeout(() => {
      stop(current, 'The Mac helper did not respond.');
    }, 5000);
    native.onDisconnect.addListener(() => {
      const error = chrome.runtime.lastError?.message;
      if (session !== current) return;
      if (!current.ready) {
        stop(current, 'Install or update the Mac helper.');
      } else {
        stop(current, error || 'The Mac helper closed unexpectedly.');
      }
    });
    native.onMessage.addListener((message) => {
      if (session !== current) return;
      if (message.type === 'ready' && !current.ready) {
        if (message.protocolVersion !== '1' || (current.automatic && message.visibilityControl !== '1')) {
          stop(current, 'Update the Mac helper.');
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
        if (!current.youtube) {
          current.source?.postMessage({ type: 'captions' });
          return;
        }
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

    if (!await handshake || session !== current) return { error: statusMessage };
    const choiceError = await prepareChoice();
    if (session !== current) return;
    if (choiceError) throw new Error(choiceError.error);
    const [selected] = await chrome.scripting.executeScript({
      target: { tabId: tab.id }, files: ['video.js', 'select-source.js']
    });
    if (session !== current) return;
    if (!selected?.result) throw new Error('No playable video was found in this tab. If it just loaded, try again.');
    current.documentId = selected.documentId;
    const target = { tabId: tab.id, documentIds: [current.documentId] };
    clearTimeout(current.timeout);
    current.timeout = setTimeout(() => stop(current, 'No video frames arrived from the selected tab.'), 10000);
    // Older Chromium builds use this capture size to lay out full-screen web videos.
    const [{ result: display }] = await chrome.scripting.executeScript({
      target, func: () => ({ width: screen.width, height: screen.height })
    });
    if (session !== current) return;
    current.display = display;
    // Auto mode leaves the foreground tab uncaptured so the site can enter real fullscreen.
    if (current.automatic) await ensureOffscreen();
    else await startKeepalive(current);
    if (session !== current) return;
    const [result] = await chrome.scripting.executeScript({ target, files: ['source.js'] });
    if (!result?.result) throw new Error('The video player changed while PiP was starting. Try again.');
  } catch (error) {
    if (session !== current) return;
    stop(current, current.ready ? error.message : 'Install or update the Mac helper.');
    return { error: statusMessage };
  }
  return {};
}

// A regular click starts PiP. Open the menu only when the user asks for controls.
chrome.action.onClicked.addListener(async (tab) => {
  try {
    if (session) {
      stop(session);
      return;
    }
    const { webVideoCaptureConsent, automaticPiP, preferredPiPMode } = await chrome.storage.local.get([
      'webVideoCaptureConsent', 'automaticPiP', 'preferredPiPMode'
    ]);
    if (session) return;
    const mode = webVideoCaptureConsent && preferredPiPMode !== 'browser' ? 'mac' : 'browser';
    const result = await togglePiP(tab, { mode, automatic: automaticPiP === true });
    if (mode === 'mac' && result?.error?.includes('Mac helper')) await openBrowserPiP(tab.id);
  } catch (error) {
    await badge('ERR', error.message);
  }
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({ id: 'pip-controls', title: 'PiP controls and settings', contexts: ['action'] });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== 'pip-controls' || !Number.isInteger(tab?.id)) return;
  try {
    await chrome.action.setPopup({ tabId: tab.id, popup: 'setup.html' });
    await chrome.action.openPopup?.({ windowId: tab.windowId });
  } catch {
    // Older browsers can open the assigned popup on the next toolbar click.
  }
});

// Only the extension’s own menu can start or stop a capture session.
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.url !== chrome.runtime.getURL('setup.html')) return;
  if (message.type === 'pip-status') {
    respond({ state: session ? (session.automatic && !session.visible ? 'Auto armed' : 'Mac PiP') : null, error: statusMessage });
    return;
  }
  if (message.type !== 'pip-toggle' || !['browser', 'mac', 'stop'].includes(message.mode)) return;
  if (message.mode === 'stop') {
    if (session) stop(session);
    respond({});
    return;
  }
  chrome.tabs.query({ active: true, lastFocusedWindow: true }).then(([tab]) => {
    if (tab?.id !== message.tabId) return { error: 'Return to the video tab and try again.' };
    return togglePiP(tab, { ...message, automatic: message.automatic === true }).then(async (result) => {
      if (!result?.error) await chrome.storage.local.set({ preferredPiPMode: message.mode });
      return result;
    });
  }).then((result) => respond(result || {}), (error) => respond({ error: error.message }));
  return true;
});

// The Mac app confirms each frame. If it stops replying, close the frozen player.
function watchForAck(current) {
  current.ackTimeout ??= setTimeout(() => stop(current, 'The Mac helper stopped responding to video frames.'), 5000);
}

// Accept connections from the selected page and this session’s hidden page.
chrome.runtime.onConnect.addListener((port) => {
  if (port.sender?.url === chrome.runtime.getURL('setup.html') && /^settings:\d+$/.test(port.name)) {
    const tabId = Number(port.name.split(':')[1]);
    port.onDisconnect.addListener(() => {
      void chrome.action.setPopup({ tabId, popup: '' }).catch(() => {});
    });
    return;
  }
  const current = session;
  const source = current?.native && port.name === 'web-video' && port.sender?.tab?.id === current.tabId &&
    port.sender?.frameId === 0 && port.sender.documentId === current.documentId && port.sender.origin === current.origin && !current?.source;
  const keepalive = port.name === `tab-keepalive:${current?.id}` && port.sender?.url === chrome.runtime.getURL('capture.html') &&
    !current?.keepalive && (!current.automatic || current.visible);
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
  port.onDisconnect.addListener(() => {
    if (source || current.keepalive === port) stop(current);
  });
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
      if (!visible) releaseKeepalive(current);
    }
    if (visible && !current.keepalive && !current.startingKeepalive) {
      current.startingKeepalive = true;
      void startKeepalive(current).catch((error) => {
        if (session === current && current.visible) stop(current, error.message);
      }).finally(() => { current.startingKeepalive = false; });
    }
    if (current.playing) {
      await badge(visible ? 'ON' : 'A', visible ? 'Stop floating video' : 'Auto PiP is ready. Click to stop.');
    }
  } catch {
    // Focus information can briefly disappear while a browser window closes.
  }
}

chrome.tabs.onActivated.addListener(() => void refreshVisibility());
chrome.windows.onFocusChanged.addListener((windowId) => void refreshVisibility(windowId));
