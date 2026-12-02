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
function workerHarness() {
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
      onConnect: event(),
      getURL: (path) => `chrome-extension://test/${path}`,
      getContexts: async () => [{}],
      connectNative: () => native,
      sendMessage: async (message) => {
        streamRequest = message;
        return { ok: true };
      }
    },
    tabCapture: { getMediaStreamId: async () => 'mock-stream' },
    scripting: { executeScript: async () => [{ result: true }] },
    tabs: { onUpdated: event(), onRemoved: event() }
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

  return { chrome, native, timers, ui, get streamRequest() { return streamRequest; } };
}

const watchTab = { id: 17, url: 'https://www.youtube.com/watch?v=example' };
const sourceSender = { tab: { id: 17 }, frameId: 0, origin: 'https://www.youtube.com' };

test('playback seeks stay within live ranges and clamp at VOD endpoints', () => {
  const context = vm.createContext({ document: { querySelector: () => null } });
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

// Cancel while the browser is still setting up to check that no helper starts by mistake.
test('a stopped startup cannot connect to the helper after a later await', async () => {
  const harness = workerHarness();
  const { chrome } = harness;
  let resolveContexts;
  let started = false;
  chrome.runtime.getContexts = () => new Promise((resolve) => { resolveContexts = resolve; });
  chrome.runtime.connectNative = () => { started = true; };
  const opening = chrome.action.onClicked.fire(watchTab);
  await chrome.action.onClicked.fire(watchTab);
  resolveContexts([{}]);
  await opening;
  assert.equal(started, false);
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
  const subframe = port('youtube-video', { ...sourceSender, frameId: 1 });
  chrome.runtime.onConnect.fire(subframe);
  assert.equal(subframe.disconnected, true);
});

// A paused video has no pending frames. A frozen helper has frames it never answered.
test('playback reports a stalled helper only while frames are awaiting acknowledgement', async () => {
  const { chrome, native, timers, ui } = workerHarness();
  await chrome.action.onClicked.fire(watchTab);
  native.onMessage.fire({ type: 'ready' });
  const source = port('youtube-video', sourceSender);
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
