// Only videos that are visible and ready can be picked for PiP.
function visibleVideoArea(video, viewportWidth, viewportHeight) {
  if (!video.videoWidth || !video.requestVideoFrameCallback || video.ended ||
      video.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) === false) return 0;
  const bounds = video.getBoundingClientRect();
  const width = Math.max(0, Math.min(bounds.right, viewportWidth) - Math.max(bounds.left, 0));
  const height = Math.max(0, Math.min(bounds.bottom, viewportHeight) - Math.max(bounds.top, 0));
  return width * height;
}

function takeVideoChoice() {
  const choice = globalThis.spacePiPChoice;
  delete globalThis.spacePiPChoice;
  return choice;
}

// Prefer the largest visible playing video so feed previews stay in the background.
function selectVideo(videos, viewportWidth, viewportHeight) {
  let selected;
  let selectedRank = -1;
  let selectedArea = 0;
  for (const video of videos) {
    const area = visibleVideoArea(video, viewportWidth, viewportHeight);
    if (!area) continue;
    const rank = video.paused ? 0 : video.muted ? 1 : 2;
    if (rank > selectedRank || (rank === selectedRank && area > selectedArea)) {
      selected = video;
      selectedRank = rank;
      selectedArea = area;
    }
  }
  return selected;
}

// YouTube can move the playing video out of its usual container during a player change.
function findPageVideo(player, page, width, height) {
  const primary = player && selectVideo(player.querySelectorAll('video'), width, height);
  return primary || selectVideo(page.querySelectorAll('video'), width, height);
}
