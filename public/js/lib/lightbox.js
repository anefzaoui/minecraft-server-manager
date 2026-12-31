// Pictures, large. Any element with data-lightbox opens one; elements with the
// same data-lightbox="group" in the page form a series.
//
//   <a href="/big.png" data-lightbox="spawn" data-caption="The spawn."><img src="/small.png" alt=""></a>
//   openLightbox([{ src, caption, alt }], 0)
//
// Arrows change the picture, + - 0 and the wheel zoom, Esc closes. On a touch
// screen: swipe sideways, swipe down to close, pinch or double tap to zoom.

import { focusables, lockScroll, pushLayer, rememberFocus } from './overlay.js';
import { leaveAndRemove, reducedMotion } from './motion.js';
import { iconSvg } from './icons.js';
import { clampView, swipeMeaning, zoomAt } from './lightboxMath.js';

/** The pictures of a trigger's series, and which one it is. */
export function seriesOf(trigger) {
  const group = trigger.dataset.lightbox;
  const all = group ? [...document.querySelectorAll(`[data-lightbox="${CSS.escape(group)}"]`)] : [trigger];
  const items = all.map((el) => {
    const img = el.matches('img') ? el : el.querySelector('img');
    const alt = img?.alt || '';
    return {
      src: el.dataset.src || el.getAttribute('href') || img?.currentSrc || img?.src,
      alt,
      caption: el.dataset.caption || alt,
    };
  });
  return { items, index: all.indexOf(trigger) };
}

export function openLightbox(items, start = 0) {
  const giveFocusBack = rememberFocus();
  const el = document.createElement('div');
  el.className = 'lightbox';
  el.dataset.layer = '';
  el.tabIndex = -1;
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-modal', 'true');
  el.setAttribute('aria-label', 'Picture');
  const many = items.length > 1;
  const button = (name, icon, label, cls = '') =>
    `<button type="button" class="lightbox-btn ${cls}" data-do="${name}" aria-label="${label}">${iconSvg(icon, 'size-5')}</button>`;
  el.innerHTML = `
    <div class="lightbox-bar">
      <span data-count class="flex-1 text-sm tabular-nums"></span>
      ${button('out', 'minus', 'Zoom out')}${button('in', 'plus', 'Zoom in')}${button('close', 'x', 'Close')}
    </div>
    <div class="lightbox-stage"><img alt="" draggable="false"></div>
    ${many ? button('previous', 'chevronLeft', 'Previous picture', 'lightbox-side left-2') + button('next', 'chevronRight', 'Next picture', 'lightbox-side right-2') : ''}
    <p data-caption class="lightbox-caption" role="status"></p>`;
  const stage = el.querySelector('.lightbox-stage');
  const img = el.querySelector('img');

  let index = start;
  let view = { scale: 1, x: 0, y: 0 };
  const size = (node) => ({ width: node.offsetWidth, height: node.offsetHeight });

  function draw({ glide = true } = {}) {
    img.style.transition = glide && !reducedMotion() ? 'transform 140ms ease-out' : 'none';
    img.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.scale})`;
    el.classList.toggle('is-zoomed', view.scale > 1);
  }
  function zoom(scale, point = { x: 0, y: 0 }, options) {
    view = zoomAt(view, scale, point, size(img), size(stage));
    draw(options);
  }
  function show(i, dir = 0) {
    index = (i + items.length) % items.length;
    const item = items[index];
    view = { scale: 1, x: 0, y: 0 };
    draw({ glide: false });
    el.classList.remove('is-broken');
    el.classList.toggle('is-loading', img.src !== new URL(item.src, location.href).href || !img.complete);
    img.src = item.src;
    img.alt = item.alt || item.caption || '';
    if (dir && !reducedMotion()) {
      img.animate(
        [
          { opacity: 0, translate: `${dir * 24}px 0` },
          { opacity: 1, translate: '0 0' },
        ],
        {
          duration: 140,
          easing: 'ease-out',
        }
      );
    }
    el.querySelector('[data-count]').textContent = many ? `${index + 1} / ${items.length}` : '';
    el.querySelector('[data-caption]').textContent = item.caption || '';
    if (many) for (const n of [1, -1]) new Image().src = items[(index + n + items.length) % items.length].src;
  }
  img.addEventListener('load', () => el.classList.remove('is-loading'));
  img.addEventListener('error', () => {
    el.classList.remove('is-loading');
    el.classList.add('is-broken');
    el.querySelector('[data-caption]').textContent = 'This picture could not be loaded.';
  });

  let isOpen = true;
  function close() {
    if (!isOpen) return;
    isOpen = false;
    pop();
    unlock();
    leaveAndRemove(el);
    giveFocusBack();
  }
  const run = {
    close,
    next: () => many && show(index + 1, 1),
    previous: () => many && show(index - 1, -1),
    in: () => zoom(view.scale * 1.5),
    out: () => zoom(view.scale / 1.5),
    reset: () => zoom(1),
  };
  const KEYS = { ArrowRight: 'next', ArrowLeft: 'previous', '+': 'in', '=': 'in', '-': 'out', 0: 'reset' };
  el.addEventListener('keydown', (e) => {
    const what = KEYS[e.key];
    if (!what || e.ctrlKey || e.metaKey) return;
    e.preventDefault();
    run[what]();
  });
  el.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-do]');
    if (btn) run[btn.dataset.do]();
  });

  // From the stage's centre, as the view's own x and y are.
  const pointOf = (e) => {
    const r = stage.getBoundingClientRect();
    return { x: e.clientX - r.left - r.width / 2, y: e.clientY - r.top - r.height / 2 };
  };
  stage.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      zoom(view.scale * Math.exp(-e.deltaY * 0.002), pointOf(e), { glide: false });
    },
    { passive: false }
  );

  const fingers = new Map();
  let from = null; // where a drag, swipe or pinch began
  let lastTap = 0;
  const spread = () => {
    const [a, b] = [...fingers.values()];
    return { distance: Math.hypot(a.x - b.x, a.y - b.y), middle: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
  };
  const begin = () => {
    const [p] = fingers.values();
    from = p ? { point: p, view, at: performance.now(), pinch: fingers.size > 1 ? spread() : null } : null;
  };
  stage.addEventListener('pointerdown', (e) => {
    if (e.button) return;
    stage.setPointerCapture(e.pointerId);
    fingers.set(e.pointerId, pointOf(e));
    begin();
  });
  stage.addEventListener('pointermove', (e) => {
    if (!fingers.has(e.pointerId) || !from) return;
    fingers.set(e.pointerId, pointOf(e));
    if (from.pinch) {
      const now = spread();
      view = from.view;
      zoom((from.view.scale * now.distance) / Math.max(1, from.pinch.distance), now.middle, { glide: false });
    } else {
      const p = pointOf(e);
      const dx = p.x - from.point.x;
      const dy = p.y - from.point.y;
      if (view.scale > 1)
        view = clampView({ ...from.view, x: from.view.x + dx, y: from.view.y + dy }, size(img), size(stage));
      else if (e.pointerType !== 'mouse') view = { scale: 1, x: many ? dx : 0, y: Math.max(0, dy) };
      draw({ glide: false });
    }
  });
  const end = (e) => {
    if (!fingers.delete(e.pointerId) || !from) return;
    const was = from;
    const p = pointOf(e);
    begin();
    if (was.pinch || e.type === 'pointercancel') {
      zoom(view.scale);
      return;
    }
    const dx = p.x - was.point.x;
    const dy = p.y - was.point.y;
    if (Math.hypot(dx, dy) < 8) {
      if (e.timeStamp - lastTap < 320) zoom(view.scale > 1 ? 1 : 2.5, p);
      else if (view.scale === 1 && document.elementFromPoint(e.clientX, e.clientY) !== img) close(); // beside the picture
      lastTap = e.timeStamp;
      return;
    }
    if (view.scale > 1) return;
    const what = e.pointerType === 'mouse' ? '' : swipeMeaning(dx, dy, performance.now() - was.at);
    if (what && (what === 'close' || many)) run[what]();
    else zoom(1);
  };
  stage.addEventListener('pointerup', end);
  stage.addEventListener('pointercancel', end);

  document.body.append(el);
  const pop = pushLayer({ el, trap: true, onEscape: close });
  const unlock = lockScroll();
  show(start);
  (focusables(el).at(many ? -1 : 2) || el).focus({ preventScroll: true });
  return { el, close };
}
