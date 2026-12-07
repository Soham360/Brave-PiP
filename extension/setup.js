const status = document.querySelector('#status');
const video = document.querySelector('#video');
const automatic = document.querySelector('#automatic');
const browserButton = document.querySelector('#browser');
const macButton = document.querySelector('#mac');
const stopButton = document.querySelector('#stop');
let tabId;

async function loadMenu() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  tabId = tab?.id;
  if (Number.isInteger(tabId)) chrome.runtime.connect({ name: `settings:${tabId}` });
  const [{ automaticPiP, webVideoCaptureConsent, preferredPiPMode }, info] = await Promise.all([
    chrome.storage.local.get(['automaticPiP', 'webVideoCaptureConsent', 'preferredPiPMode']),
    chrome.runtime.sendMessage({ type: 'pip-status' })
  ]);
  const preferred = webVideoCaptureConsent && preferredPiPMode !== 'browser' ? 'mac' : 'browser';
  document.querySelector(`#${preferred}-mode .default`).hidden = false;
  automatic.checked = automaticPiP === true;
  macButton.textContent = webVideoCaptureConsent ? 'Start Mac PiP' : 'Allow and start Mac PiP';
  macButton.hidden = Boolean(info?.state);
  stopButton.hidden = !info?.state;
  status.textContent = info?.error || info?.state || 'Choose how this video floats.';
  if (!tab?.url?.startsWith('https:')) {
    browserButton.disabled = true;
    macButton.disabled = true;
    status.textContent = 'Open an HTTPS page with a video first.';
    return;
  }
  try {
    const [injection] = await chrome.scripting.executeScript({
      target: { tabId }, files: ['video.js', 'list-videos.js']
    });
    const { choices = [], browserPiP } = injection?.result || {};
    if (browserPiP) {
      browserButton.textContent = 'Close Browser PiP';
      if (!info?.state && !info?.error) status.textContent = 'Browser PiP is open.';
    }
    if (choices.length > 1) {
      for (const choice of choices) video.add(new Option(choice.label, choice.id));
      video.addEventListener('change', () => {
        browserButton.textContent = browserPiP && !video.value ? 'Close Browser PiP' : 'Open Browser PiP';
      });
      document.querySelector('#video-picker').hidden = false;
    }
  } catch {
    // The browser may block injection on protected pages.
  }
}

async function run(mode) {
  browserButton.disabled = macButton.disabled = stopButton.disabled = true;
  try {
    status.textContent = mode === 'stop' ? 'Stopping PiP…' : 'Starting PiP…';
    const response = await chrome.runtime.sendMessage({
      type: 'pip-toggle', mode, tabId, choice: video.value, automatic: automatic.checked
    });
    if (!response || response.error) throw new Error(response?.error || 'PiP could not start.');
    window.close();
  } catch (error) {
    status.textContent = error.message;
    browserButton.disabled = macButton.disabled = stopButton.disabled = false;
  }
}

browserButton.addEventListener('click', () => void run('browser'));
macButton.addEventListener('click', () => void run('mac'));
stopButton.addEventListener('click', () => void run('stop'));
void loadMenu().catch((error) => { status.textContent = error.message; });
