// Zooming and panning a picture. Pure numbers, no DOM, so
// test/ui-lightbox-math.test.js runs this same file in Node.
// A view is { scale, x, y }: x and y move the picture's centre away from the stage's.

export const MIN_SCALE = 1;
export const MAX_SCALE = 8;

const clamp = (n, low, high) => Math.max(low, Math.min(high, n)) + 0; // + 0 turns -0 into 0

/** Keep the picture's edges at or outside the stage's, and a picture smaller than it centred. */
export function clampView(view, picture, stage) {
  const scale = clamp(view.scale, MIN_SCALE, MAX_SCALE);
  const spareX = Math.max(0, (picture.width * scale - stage.width) / 2);
  const spareY = Math.max(0, (picture.height * scale - stage.height) / 2);
  return { scale, x: clamp(view.x, -spareX, spareX), y: clamp(view.y, -spareY, spareY) };
}

/** Zoom to `scale` with the point under the pointer (measured from the stage's centre) staying put. */
export function zoomAt(view, scale, point, picture, stage) {
  const next = clamp(scale, MIN_SCALE, MAX_SCALE);
  const k = next / view.scale;
  return clampView(
    { scale: next, x: point.x - (point.x - view.x) * k, y: point.y - (point.y - view.y) * k },
    picture,
    stage
  );
}

/** What a finger's swipe over an unzoomed picture means: 'next', 'previous', 'close' or ''. */
export function swipeMeaning(dx, dy, ms) {
  const quick = ms < 300;
  const enough = quick ? 40 : 90;
  if (Math.abs(dx) > Math.abs(dy) * 1.3 && Math.abs(dx) > enough) return dx < 0 ? 'next' : 'previous';
  if (dy > Math.abs(dx) * 1.3 && dy > enough) return 'close';
  return '';
}
