// Keep references in this extension’s isolated world so the menu can pick the exact video.
(() => {
  const youtube = location.origin === 'https://www.youtube.com' && location.pathname === '/watch';
  const player = youtube ? document.querySelector('#movie_player') : null;
  const visible = [...document.querySelectorAll('video')].filter((video) => visibleVideoArea(video, innerWidth, innerHeight));
  const primary = player && visible.filter((video) => player.contains(video));
  const candidates = primary?.length ? primary : visible;
  globalThis.spacePiPVideos = new Map();
  const choices = candidates.map((video, index) => {
    const id = crypto.randomUUID();
    globalThis.spacePiPVideos.set(id, video);
    const label = video.getAttribute('aria-label') || video.title || `Video ${index + 1}`;
    return { id, label: label.slice(0, 80) + (video.paused ? ' (paused)' : ' (playing)') };
  });
  return { choices, browserPiP: Boolean(document.pictureInPictureElement) };
})();
