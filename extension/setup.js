const allow = document.querySelector('#allow');
const instructions = document.querySelector('#next-step');
const status = document.querySelector('#helper-status');
const reason = new URLSearchParams(location.search).get('helper');

if (reason === 'unavailable' || reason === 'update') {
  status.textContent = reason === 'update'
    ? 'Update the Mac helper to use this version of Brave Space PiP.'
    : 'The Mac helper is missing or could not start. Install the helper and try again.';
  status.hidden = false;
}

function showNextStep() {
  allow.hidden = true;
  instructions.hidden = false;
}

chrome.storage.local.get('webVideoCaptureConsent').then(({ webVideoCaptureConsent }) => {
  if (webVideoCaptureConsent === true) showNextStep();
});

allow.addEventListener('click', async () => {
  allow.disabled = true;
  try {
    await chrome.storage.local.set({ webVideoCaptureConsent: true });
    showNextStep();
  } catch {
    status.textContent = 'Could not save your choice. Try again.';
    status.hidden = false;
    allow.disabled = false;
  }
});
