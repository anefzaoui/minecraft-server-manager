// Where a floating box (tooltip, menu, list, panel) goes next to its anchor. Pure numbers, no DOM,
// so test/ui-placement.test.js runs this same file in Node.

const OPPOSITE = { top: 'bottom', bottom: 'top', left: 'right', right: 'left' };
const clamp = (n, low, high) => Math.max(low, Math.min(n, Math.max(low, high)));

/**
 * The wanted side when the box fits there, then the opposite one, then (with
 * `sides`) beside the anchor, else the roomier of the two with a height to
 * scroll in. The box never covers the anchor and never leaves the window.
 * @param {{ top: number, left: number, right: number, bottom: number }} anchor
 * @param {{ width: number, height: number }} box
 * @param {{ width: number, height: number }} view
 * @param {{ side?: 'top'|'bottom', align?: 'start'|'center'|'end', gap?: number, margin?: number, sides?: boolean }} [options]
 * @returns {{ left: number, top: number, side: string, maxHeight: number }}
 */
export function placeBox(anchor, box, view, options = {}) {
  const { side = 'bottom', align = 'start', gap = 4, margin = 8, sides = false } = options;
  const room = {
    top: anchor.top - gap - margin,
    bottom: view.height - anchor.bottom - gap - margin,
    left: anchor.left - gap - margin,
    right: view.width - anchor.right - gap - margin,
  };
  const order = [side, OPPOSITE[side]];
  let picked = order.find((s) => box.height <= room[s]);
  if (!picked && sides) picked = ['right', 'left'].find((s) => box.width <= room[s]);
  if (!picked) picked = room[order[0]] >= room[order[1]] ? order[0] : order[1];

  if (picked === 'left' || picked === 'right') {
    const middle = (anchor.top + anchor.bottom - box.height) / 2;
    return {
      side: picked,
      left: picked === 'right' ? anchor.right + gap : anchor.left - gap - box.width,
      top: clamp(middle, margin, view.height - margin - box.height),
      maxHeight: view.height - 2 * margin,
    };
  }
  const maxHeight = Math.max(0, room[picked]);
  const height = Math.min(box.height, maxHeight);
  const lefts = {
    start: anchor.left,
    center: (anchor.left + anchor.right - box.width) / 2,
    end: anchor.right - box.width,
  };
  return {
    side: picked,
    left: clamp(lefts[align], margin, view.width - margin - box.width),
    top: picked === 'bottom' ? anchor.bottom + gap : anchor.top - gap - height,
    maxHeight,
  };
}
