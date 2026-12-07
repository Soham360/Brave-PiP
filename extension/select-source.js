// Pick the video before tab capture can change the page’s viewport.
(() => {
  const player = location.origin === 'https://www.youtube.com' && location.pathname === '/watch'
    ? document.querySelector('#movie_player') : null;
  const chosen = takeVideoChoice();
  const video = chosen || findPageVideo(player, document, innerWidth, innerHeight);
  if (!video?.isConnected) return false;
  globalThis.spacePiPSource = video;
  return true;
})();
