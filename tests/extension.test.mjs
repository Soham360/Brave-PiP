import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

function load(name, globals) {
  return vm.runInNewContext(readFileSync(new URL(`../extension/${name}`, import.meta.url), 'utf8'), globals);
}

function event() {
  let listener;
  return { addListener(callback) { listener = callback; }, fire(...args) { return listener?.(...args); } };
}

function port(name, sender = {}) {
  return {
    name, sender, onMessage: event(), onDisconnect: event(), messages: [],
    postMessage(message) { this.messages.push(message); },
    disconnect() { this.disconnected = true; }
  };
}

// These stand-ins let us test browser events without opening Brave.
function workerHarness({ consent = true, protocolVersion = "1", autoReady = true, automaticPiP = false, visibilityControl = "1" } = {}) {
  const native = port('native');
  const timers = new Set();
  const ui = { title: '', badge: '' };
  let streamRequest;

  let nextSessionId = 0;
  const chrome = {
    action: {
      onClicked: event(),
      async setTitle({ title }) { ui.title = title; },
      async setBadgeText({ text }) { ui.badge = text; }
    },
    runtime: {
      onInstalled: event(),
      onConnect: event(),
      onMessage: event(),
      getURL: (path) => `chrome-extension://test/${path}`,
      getContexts: async () => [{}],
      connectNative: () => {
        if (autoReady) queueMicrotask(() => native.onMessage.fire({ type: 'ready', protocolVersion, visibilityControl }));
        return native;
      },
      sendMessage: async (message) => {
        streamRequest = message;
        return { ok: true };
      }
    },
    contextMenus: { onClicked: event(), create() {} },
    storage: { local: { get: async () => ({ webVideoCaptureConsent: consent, automaticPiP }), set: async () => {} } },
    tabCapture: { getMediaStreamId: async () => 'mock-stream' },
    scripting: { executeScript: async () => [{ result: true, documentId: 'selected-document' }] },
    windows: { WINDOW_ID_NONE: -1, onFocusChanged: event(),
      getLastFocused: async () => ({ id: 4, focused: true }) },
    tabs: { onActivated: event(), query: async () => [{ id: 17 }], onUpdated: event(), onRemoved: event(), create: async () => assert.fail('Setup must not open a browser tab') }
  };

  const context = vm.createContext({
    URL, chrome, crypto: { randomUUID: () => `test-${++nextSessionId}` },
    setTimeout(callback, delay) {
      const timer = { callback, delay };
      timers.add(timer);
      return timer;
    },
    clearTimeout(timer) { timers.delete(timer); }
  });

  load('worker.js', context);
  const toolbarClick = chrome.action.onClicked.fire;
  chrome.action.onClicked.fire = (tab) => context.togglePiP(tab, { mode: consent ? 'mac' : 'browser', automatic: automaticPiP });
  return { chrome, native, timers, ui, toolbarClick, get streamRequest() { return streamRequest; } };
}

const watchTab = { id: 17, url: 'https://www.youtube.com/watch?v=example' };
const sourceSender = { tab: { id: 17 }, frameId: 0, documentId: 'selected-document', origin: 'https://www.youtube.com' };

test('playback seeks stay within live ranges and clamp at VOD endpoints', () => {
  const context = vm.createContext({ location: { origin: 'https://example.com' }, innerWidth: 800, innerHeight: 600, document: { querySelectorAll: () => [] } });
  load('video.js', context);
  load('source.js', context);
  const ranges = [[100, 120], [135, 146]];
  const seekable = { length: ranges.length, start: (i) => ranges[i][0], end: (i) => ranges[i][1] };
  const live = { currentTime: 115, duration: Infinity, seekable };
  context.seekVideo(live, 10);
  assert.equal(live.currentTime, 135);
  context.seekVideo(live, -10);
  assert.equal(live.currentTime, 120);
  live.currentTime = 103;
  context.seekVideo(live, -10);
  assert.equal(live.currentTime, 100);
  const vod = { currentTime: 13, duration: 15, seekable: { length: 0 } };
  context.seekVideo(vod, 10);
  assert.equal(vod.currentTime, 15);
});

test('capture startup reports the actual browser failure', async () => {
  const { chrome, ui } = workerHarness();
  chrome.runtime.sendMessage = async () => ({ error: 'Capture is already active' });
  await chrome.action.onClicked.fire(watchTab);
  assert.equal(ui.badge, 'ERR');
  assert.equal(ui.title, 'Capture is already active');
});

test('a fresh install opens browser PiP without helper or capture setup', async () => {
  const { chrome, ui } = workerHarness({ consent: false });
  chrome.runtime.connectNative = () => assert.fail('The helper started before consent');
  chrome.tabCapture.getMediaStreamId = () => assert.fail('Capture started before consent');
  chrome.scripting.executeScript = async ({ target, files }) => {
    assert.equal(target.tabId, watchTab.id);
    assert.deepEqual([...files], ['video.js', 'browser-pip.js']);
    return [{ result: { ok: true } }];
  };
  await chrome.action.onClicked.fire(watchTab);
  assert.equal(ui.badge, '');
});

test('browser PiP opens the supported video and closes an existing PiP window', async () => {
  let opened = 0;
  let closed = 0;
  const eligible = { requestPictureInPicture: async () => { opened++; } };
  const blocked = { disablePictureInPicture: true };
  const document = {
    pictureInPictureEnabled: true,
    querySelectorAll: () => [blocked, eligible],
    exitPictureInPicture: async () => { closed++; }
  };
  const context = {
    takeVideoChoice: () => undefined,
    document, innerWidth: 800, innerHeight: 600,
    selectVideo(videos) {
      assert.deepEqual([...videos], [eligible]);
      return videos[0];
    }
  };
  assert.equal((await load('browser-pip.js', context)).ok, true);
  document.pictureInPictureElement = eligible;
  assert.equal((await load('browser-pip.js', context)).ok, true);
  assert.equal(opened, 1);
  assert.equal(closed, 1);
});

test('an outdated helper reports an error without starting capture', async () => {
  const { chrome, ui } = workerHarness({ protocolVersion: '0' });
  chrome.tabCapture.getMediaStreamId = () => assert.fail('Capture started before the helper was ready');
  await chrome.action.onClicked.fire(watchTab);
  assert.equal(ui.title, 'Update the Mac helper.');

});

test('a missing helper reports an error without starting capture', async () => {
  const { chrome, native, ui } = workerHarness({ autoReady: false });
  chrome.tabCapture.getMediaStreamId = () => assert.fail('Capture started before the helper was ready');
  const opening = chrome.action.onClicked.fire(watchTab);
  await new Promise((resolve) => setImmediate(resolve));
  native.onDisconnect.fire();
  await opening;
  assert.equal(ui.title, 'Install or update the Mac helper.');
});

test('only the toolbar menu can send setup commands and only for its active tab', async () => {
  const { chrome } = workerHarness();
  const request = { type: 'pip-toggle', mode: 'browser', tabId: watchTab.id };
  const sender = { url: 'chrome-extension://test/setup.html' };
  const send = (message) => new Promise((resolve) => chrome.runtime.onMessage.fire(message, sender, resolve));
  assert.equal(chrome.runtime.onMessage.fire(request, { url: watchTab.url }, assert.fail), undefined);
  assert.match((await send({ ...request, tabId: 18 })).error, /Return to the video tab/);
  chrome.tabs.query = async () => [watchTab];
  chrome.scripting.executeScript = async ({ files }) => {
    assert.equal(files.at(-1), 'browser-pip.js');
    return [{ result: { ok: true } }];
  };
  assert.equal((await send(request)).ok, true);
});

test('standard captions ignore chapters and work without YouTube markup', () => {
  const context = vm.createContext({
    location: { origin: 'https://example.com' }, innerWidth: 800, innerHeight: 600,
    document: { querySelectorAll: () => [] }
  });
  load('video.js', context);
  load('source.js', context);
  const captions = { kind: 'captions' };
  const subtitles = { kind: 'subtitles' };
  assert.deepEqual([...context.captionTracks([{ kind: 'chapters' }, captions, subtitles])], [captions, subtitles]);
});

test('cancel during the helper check prevents the video from starting', async () => {
  const { chrome, native, ui } = workerHarness({ autoReady: false });
  chrome.tabCapture.getMediaStreamId = () => assert.fail('Capture started after cancellation');
  const opening = chrome.action.onClicked.fire(watchTab);
  await new Promise((resolve) => setImmediate(resolve));
  await chrome.action.onClicked.fire(watchTab);
  await opening;
  assert.equal(ui.badge, '');
  assert.equal(native.disconnected, true);
});

test('stale keepalive and subframe ports cannot attach to the current session', async () => {
  const harness = workerHarness();
  const { chrome } = harness;
  await chrome.action.onClicked.fire(watchTab);
  const stale = port('tab-keepalive:old-session', { url: chrome.runtime.getURL('capture.html') });
  chrome.runtime.onConnect.fire(stale);
  assert.equal(stale.disconnected, true);
  const actual = port(`tab-keepalive:${harness.streamRequest.id}`, { url: chrome.runtime.getURL('capture.html') });
  chrome.runtime.onConnect.fire(actual);
  assert.notEqual(actual.disconnected, true);
  const subframe = port('web-video', { ...sourceSender, frameId: 1 });
  chrome.runtime.onConnect.fire(subframe);
  assert.equal(subframe.disconnected, true);
});

// A paused video has no pending frames. A frozen helper has frames it never answered.
test('playback reports a stalled helper only while frames are awaiting acknowledgement', async () => {
  const { chrome, native, timers, ui } = workerHarness();
  await chrome.action.onClicked.fire(watchTab);
  native.onMessage.fire({ type: 'ready' });
  const source = port('web-video', sourceSender);
  chrome.runtime.onConnect.fire(source);
  source.onMessage.fire({ type: 'frame', jpeg: 'AQID' });
  native.onMessage.fire({ type: 'ack' });
  assert.equal(ui.badge, 'ON');
  assert.equal(timers.size, 0);
  source.onMessage.fire({ type: 'frame', jpeg: 'AQID' });
  const timer = [...timers].find(({ delay }) => delay === 5000);
  assert.ok(timer);
  timer.callback();
  assert.equal(ui.badge, 'ERR');
  assert.match(ui.title, /stopped responding/);
  assert.equal(native.disconnected, true);
});

test('caption command performs one click in the active player and skips unavailable tracks', async () => {
  const { chrome, native } = workerHarness();
  let clicks = 0;
  const button = { disabled: false, click() { clicks++; }, getAttribute: () => null };
  chrome.scripting.executeScript = async ({ world, func }) => {
    if (world === 'MAIN') {
      vm.runInNewContext(`(${func})()`, {
        location: { origin: 'https://www.youtube.com', pathname: '/watch' },
        document: { querySelector: () => button }
      });
    }
    return [{ result: true, documentId: 'selected-document' }];
  };
  await chrome.action.onClicked.fire(watchTab);
  native.onMessage.fire({ type: 'captions' });
  assert.equal(clicks, 1);
  button.disabled = true;
  native.onMessage.fire({ type: 'captions' });
  assert.equal(clicks, 1);
});

test('return to Brave activates the original tab and focuses its current window', async () => {
  const { chrome, native } = workerHarness();
  const calls = [];
  chrome.tabs.update = async (id, changes) => {
    calls.push(['tab', id, changes.active]);
    return { windowId: 42 };
  };
  chrome.windows = { update: async (id, changes) => {
    calls.push(['window', id, changes.focused]);
  } };
  await chrome.action.onClicked.fire(watchTab);
  native.onMessage.fire({ type: 'return-to-tab' });
  native.onMessage.fire({ type: 'return-to-tab' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, [['tab', watchTab.id, true], ['window', 42, true]]);
  assert.equal(native.disconnected, true);
});

test('feed selection prefers visible playing video and ignores hidden or ended clips', () => {
  const context = vm.createContext({ location: { origin: 'https://example.com' },
    innerWidth: 800, innerHeight: 600, document: { querySelectorAll: () => [] } });
  load('video.js', context);
  load('source.js', context);
  function visible(right, attributes = {}) {
    return { videoWidth: 640, requestVideoFrameCallback() {},
      getBoundingClientRect: () => ({ left: 0, top: 0, right, bottom: 300 }), ...attributes };
  }
  const paused = visible(800, { paused: true });
  const muted = visible(700, { muted: true });
  const playing = visible(400);
  const hidden = visible(800, { checkVisibility: () => false });
  const offscreen = visible(800, { getBoundingClientRect: () => ({ left: 900, top: 0, right: 1300, bottom: 300 }) });
  assert.equal(context.selectVideo([paused, muted, hidden, offscreen, playing], 800, 600), playing);
  assert.equal(context.selectVideo([hidden, offscreen, paused], 800, 600), paused);
  assert.equal(context.selectVideo([hidden, offscreen, visible(800, { ended: true })], 800, 600), undefined);
});

test('a non-YouTube player can connect only from its selected tab and origin', async () => {
  for (const origin of ['https://www.instagram.com', 'https://x.com', 'https://vimeo.com']) {
    const { chrome, native } = workerHarness();
    const tab = { id: 9, url: origin + '/video' };
    await chrome.action.onClicked.fire(tab);
    const wrong = port('web-video', { tab: { id: 9 }, frameId: 0, documentId: 'selected-document', origin: 'https://example.com' });
    chrome.runtime.onConnect.fire(wrong);
    assert.equal(wrong.disconnected, true);
    const source = port('web-video', { tab: { id: 9 }, frameId: 0, documentId: 'selected-document', origin });
    chrome.runtime.onConnect.fire(source);
    assert.equal(source.messages[0].type, 'ready');
    source.onMessage.fire({ type: 'frame', jpeg: 'AQID' });
    assert.equal(native.messages[0].jpeg, 'AQID');
  }
});

test('automatic PiP hides on the source tab and appears on tab and window switches', async () => {
  const { chrome, native, ui } = workerHarness({ automaticPiP: true });
  let activeTab = watchTab.id;
  chrome.tabs.query = async () => [{ id: activeTab }];
  await chrome.action.onClicked.fire(watchTab);
  assert.equal(native.messages.at(-1).visible, false);
  native.onMessage.fire({ type: 'ack' });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  await settle();
  assert.equal(ui.badge, 'A');
  assert.match(ui.title, /Auto PiP is ready/);
  activeTab = 23;
  chrome.tabs.onActivated.fire();
  await settle();
  assert.equal(native.messages.at(-1).visible, true);
  assert.equal(ui.badge, 'ON');
  activeTab = watchTab.id;
  chrome.tabs.onActivated.fire();
  await settle();
  assert.equal(native.messages.at(-1).visible, false);
  chrome.windows.onFocusChanged.fire(-1);
  await settle();
  assert.equal(native.messages.at(-1).visible, true);
  chrome.windows.onFocusChanged.fire(4);
  await settle();
  assert.equal(native.messages.at(-1).visible, false);
});

test('automatic PiP captures only after leaving the source tab and releases it on return', async () => {
  const { chrome, native, ui } = workerHarness({ automaticPiP: true });
  let activeTab = watchTab.id;
  let captureCount = 0;
  let keepalive;
  chrome.tabs.query = async () => [{ id: activeTab }];
  chrome.tabCapture.getMediaStreamId = async () => {
    assert.notEqual(activeTab, watchTab.id);
    captureCount++;
    return 'mock-stream';
  };
  chrome.runtime.sendMessage = async ({ id }) => {
    keepalive = port(`tab-keepalive:${id}`, { url: 'chrome-extension://test/capture.html' });
    chrome.runtime.onConnect.fire(keepalive);
    return { ok: true };
  };
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  await chrome.action.onClicked.fire(watchTab);
  native.onMessage.fire({ type: 'ack' });
  await settle();
  assert.equal(captureCount, 0);
  activeTab = 23;
  chrome.tabs.onActivated.fire();
  await settle();
  assert.equal(captureCount, 1);
  assert.equal(keepalive.disconnected, undefined);
  activeTab = watchTab.id;
  chrome.tabs.onActivated.fire();
  await settle();
  assert.equal(keepalive.disconnected, true);
  keepalive.onDisconnect.fire();
  assert.equal(native.disconnected, undefined);
  assert.equal(ui.badge, 'A');
});

test('automatic PiP requires a helper that can hide the window', async () => {
  const { chrome, ui } = workerHarness({ automaticPiP: true, visibilityControl: '0' });
  chrome.tabCapture.getMediaStreamId = () => assert.fail('Capture started with an incompatible helper');
  await chrome.action.onClicked.fire(watchTab);
  assert.equal(ui.title, 'Update the Mac helper.');
});

test('the tab keepalive uses the source display size without capturing audio', async () => {
  const onMessage = event();
  let constraints;
  const chrome = { runtime: { id: 'test', onMessage, connect: () => port('capture') } };
  load('capture.js', { chrome, navigator: { mediaDevices: {
    async getUserMedia(options) {
      constraints = options;
      return { getVideoTracks: () => [{}] };
    }
  } } });
  const response = await new Promise((resolve) => {
    onMessage.fire({ type: 'keep-tab-active', id: 'session', streamId: 'video',
      display: { width: 1470, height: 956 } }, { id: 'test' }, resolve);
  });
  assert.equal(response.ok, true);
  assert.equal(constraints.audio, false);
  assert.equal(constraints.video.mandatory.maxWidth, 1470);
  assert.equal(constraints.video.mandatory.maxHeight, 956);
  assert.equal(constraints.video.mandatory.maxFrameRate, 5);
});

test('Mac PiP selects the video before tab capture changes the viewport', async () => {
  const { chrome } = workerHarness();
  let selected = false;
  chrome.scripting.executeScript = async ({ files }) => {
    if (files?.includes('select-source.js')) selected = true;
    return [{ result: true, documentId: 'selected-document' }];
  };
  chrome.tabCapture.getMediaStreamId = async () => {
    assert.equal(selected, true);
    return 'mock-stream';
  };
  await chrome.action.onClicked.fire(watchTab);
  assert.equal(selected, true);
});

test('YouTube source selection finds a playing video outside the player container', () => {
  const video = {
    isConnected: true, videoWidth: 640, requestVideoFrameCallback() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 640, bottom: 360 })
  };
  const context = vm.createContext({
    location: { origin: 'https://www.youtube.com', pathname: '/watch' },
    innerWidth: 800, innerHeight: 600,
    document: {
      querySelector: () => ({ querySelectorAll: () => [] }),
      querySelectorAll: () => [video]
    }
  });
  load('video.js', context);
  assert.equal(load('select-source.js', context), true);
  assert.equal(context.spacePiPSource, video);
});

test('a normal toolbar click opens browser PiP on a fresh install without opening the menu', async () => {
  const { chrome, toolbarClick } = workerHarness({ consent: false });
  const injected = [];
  chrome.runtime.connectNative = () => assert.fail('Basic PiP must work without a helper');
  chrome.scripting.executeScript = async ({ files }) => {
    injected.push(...files);
    return [{ result: { ok: true } }];
  };
  await toolbarClick(watchTab);
  assert.deepEqual(injected, ['video.js', 'browser-pip.js']);
});

test('the toolbar remembers Browser PiP even after the user has approved Mac capture', async () => {
  const { chrome, toolbarClick } = workerHarness();
  chrome.storage.local.get = async () => ({ webVideoCaptureConsent: true, preferredPiPMode: 'browser' });
  chrome.runtime.connectNative = () => assert.fail('Browser PiP should be the preferred mode');
  let opened = false;
  chrome.scripting.executeScript = async ({ files }) => {
    opened = files.includes('browser-pip.js');
    return [{ result: { ok: true } }];
  };
  await toolbarClick(watchTab);
  assert.equal(opened, true);
});

test('a replacement document on the same origin cannot join the existing capture', async () => {
  const { chrome } = workerHarness();
  await chrome.action.onClicked.fire(watchTab);
  const replacement = port('web-video', {
    tab: { id: watchTab.id }, frameId: 0, documentId: 'replacement', origin: 'https://www.youtube.com'
  });
  chrome.runtime.onConnect.fire(replacement);
  assert.equal(replacement.disconnected, true);
});
