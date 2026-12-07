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
  const setupTabs = [];
  let nextSessionId = 0;
  const chrome = {
    action: {
      onClicked: event(),
      async setTitle({ title }) { ui.title = title; },
      async setBadgeText({ text }) { ui.badge = text; }
    },
    runtime: {
      onConnect: event(),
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
    storage: { local: { get: async () => ({ webVideoCaptureConsent: consent, automaticPiP }) } },
    tabCapture: { getMediaStreamId: async () => 'mock-stream' },
    scripting: { executeScript: async () => [{ result: true }] },
    windows: { WINDOW_ID_NONE: -1, onFocusChanged: event(),
      getLastFocused: async () => ({ id: 4, focused: true }) },
    tabs: { onActivated: event(), query: async () => [{ id: 17 }], onUpdated: event(), onRemoved: event(), create: async ({ url }) => { setupTabs.push(url); } }
  };

  load('worker.js', {
    URL, chrome, crypto: { randomUUID: () => `test-${++nextSessionId}` },
    setTimeout(callback, delay) {
      const timer = { callback, delay };
      timers.add(timer);
      return timer;
    },
    clearTimeout(timer) { timers.delete(timer); }
  });

  return { chrome, native, timers, ui, setupTabs, get streamRequest() { return streamRequest; } };
}

const watchTab = { id: 17, url: 'https://www.youtube.com/watch?v=example' };
const sourceSender = { tab: { id: 17 }, frameId: 0, origin: 'https://www.youtube.com' };

test('playback seeks stay within live ranges and clamp at VOD endpoints', () => {
  const context = vm.createContext({ location: { origin: 'https://example.com' }, innerWidth: 800, innerHeight: 600, document: { querySelectorAll: () => [] } });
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

test('the first click explains capture before opening the helper or requesting a stream', async () => {
  const { chrome, setupTabs } = workerHarness({ consent: false });
  chrome.runtime.connectNative = () => assert.fail('The helper started before consent');
  chrome.tabCapture.getMediaStreamId = () => assert.fail('Capture started before consent');
  await chrome.action.onClicked.fire(watchTab);
  assert.deepEqual(setupTabs, ['chrome-extension://test/setup.html']);
});

test('an outdated helper opens setup without starting capture', async () => {
  const { chrome, setupTabs, ui } = workerHarness({ protocolVersion: '0' });
  chrome.tabCapture.getMediaStreamId = () => assert.fail('Capture started before the helper was ready');
  await chrome.action.onClicked.fire(watchTab);
  assert.equal(ui.title, 'Update the Mac helper.');
  assert.deepEqual(setupTabs, ['chrome-extension://test/setup.html?helper=update']);
});

test('a missing helper opens setup without starting capture', async () => {
  const { chrome, native, setupTabs } = workerHarness({ autoReady: false });
  chrome.tabCapture.getMediaStreamId = () => assert.fail('Capture started before the helper was ready');
  const opening = chrome.action.onClicked.fire(watchTab);
  await new Promise((resolve) => setImmediate(resolve));
  native.onDisconnect.fire();
  await opening;
  assert.deepEqual(setupTabs, ['chrome-extension://test/setup.html?helper=unavailable']);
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
    return [{ result: true }];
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
    const wrong = port('web-video', { tab: { id: 9 }, frameId: 0, origin: 'https://example.com' });
    chrome.runtime.onConnect.fire(wrong);
    assert.equal(wrong.disconnected, true);
    const source = port('web-video', { tab: { id: 9 }, frameId: 0, origin });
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
  assert.equal(ui.badge, 'AUTO');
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

test('automatic PiP requires a helper that can hide the window', async () => {
  const { chrome, setupTabs } = workerHarness({ automaticPiP: true, visibilityControl: '0' });
  chrome.tabCapture.getMediaStreamId = () => assert.fail('Capture started with an incompatible helper');
  await chrome.action.onClicked.fire(watchTab);
  assert.deepEqual(setupTabs, ['chrome-extension://test/setup.html?helper=update']);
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
