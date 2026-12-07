// The browser can float the original video without copying frames to a Mac helper.
(async () => {
  const choice = takeVideoChoice();
  if (document.pictureInPictureElement && (!choice || document.pictureInPictureElement === choice)) {
    await document.exitPictureInPicture();
    return;
  }
  if (!document.pictureInPictureEnabled) throw new Error('Browser PiP is unavailable on this page.');
  const video = choice || selectVideo(
    [...document.querySelectorAll('video')].filter((video) => !video.disablePictureInPicture),
    innerWidth,
    innerHeight
  );
  if (!video || video.disablePictureInPicture) throw new Error('Play a visible video that supports browser PiP first.');
  try {
    await video.requestPictureInPicture();
  } catch (error) {
    if (error.name !== 'NotAllowedError') throw error;

    // Some browser versions require a click inside the page itself.
    document.querySelector('[data-brave-space-pip-launch]')?.remove();
    const host = document.createElement('div');
    host.setAttribute('data-brave-space-pip-launch', '');
    const button = document.createElement('button');
    button.textContent = 'Open Picture-in-Picture';
    button.type = 'button';
    button.style.cssText = 'position:fixed;bottom:24px;right:24px;z-index:2147483647;padding:10px 16px;font:menu;color:white;background:#232323;border:1px solid #aaa;border-radius:8px;cursor:pointer';
    host.attachShadow({ mode: 'closed' }).append(button);
    (document.fullscreenElement || document.body).append(host);
    const expiry = setTimeout(() => host.remove(), 15000);
    button.addEventListener('click', async (event) => {
      if (!event.isTrusted) return;
      try {
        await video.requestPictureInPicture();
        clearTimeout(expiry);
        host.remove();
      } catch {
        button.textContent = 'Picture-in-Picture unavailable';
        button.disabled = true;
      }
    });
  }
})().then(() => ({ ok: true }), (error) => ({ error: error.message }));
