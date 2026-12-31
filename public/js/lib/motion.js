// Motion for scripts, on the same scale as the --motion-* tokens in input.css.
// Everything here is decoration: the state changes at once, the movement follows.

export const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const FAST = 90;
const BASE = 140;
const EASE_OUT = 'cubic-bezier(0.2, 0.8, 0.2, 1)';

/**
 * Play the leaving half of an element's CSS animation, then remove it. The
 * element stops taking clicks and is hidden from screen readers right away.
 */
export function leaveAndRemove(el) {
  if (!el.isConnected || el.dataset.leaving !== undefined) return;
  el.dataset.leaving = '';
  el.style.pointerEvents = 'none';
  el.setAttribute('aria-hidden', 'true');
  if (reducedMotion()) {
    el.remove();
    return;
  }
  const done = () => el.remove();
  el.addEventListener('animationend', (e) => e.target === el && done());
  setTimeout(done, 400); // an animation that never ran (a hidden tab) must not leave it behind
}

const turns = new WeakMap(); // element -> number of its latest reveal

/**
 * Show or hide a section with a short fade and a small slide. Works on
 * elements hidden by the `hidden` class or the `hidden` attribute.
 */
export function reveal(el, show, { animate = true } = {}) {
  if (!el) return;
  const turn = (turns.get(el) || 0) + 1;
  turns.set(el, turn);
  const isHidden = el.classList.contains('hidden') || el.hidden;
  const hide = (on) => {
    el.classList.toggle('hidden', on);
    if (!on) el.hidden = false;
  };
  if (!animate || reducedMotion() || !el.animate) {
    hide(!show);
    return;
  }
  if (show) {
    hide(false);
    if (isHidden) {
      el.animate(
        [
          { opacity: 0, transform: 'translateY(-4px)' },
          { opacity: 1, transform: 'none' },
        ],
        {
          duration: BASE,
          easing: EASE_OUT,
        }
      );
    }
    return;
  }
  if (isHidden) return;
  el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: FAST, easing: 'ease-in' }).finished.then(
    () => turns.get(el) === turn && hide(true),
    () => {}
  );
}

/** Let elements glide from where they were (`before`: element -> top) to where they are now. */
export function glideFrom(before) {
  if (!before.size || reducedMotion()) return;
  for (const [el, top] of before) {
    if (!el.isConnected || el.dataset.leaving !== undefined) continue;
    const shift = top - el.getBoundingClientRect().top;
    if (Math.abs(shift) < 1) continue;
    el.animate([{ transform: `translateY(${shift}px)` }, { transform: 'none' }], { duration: BASE, easing: EASE_OUT });
  }
}

/** A short sideways nudge: "not yet, look here". */
export function nudge(el) {
  if (reducedMotion() || !el.animate) return;
  el.animate(
    [0, -5, 4, -2, 0].map((x) => ({ transform: `translateX(${x}px)` })),
    { duration: 220, easing: 'ease-out' }
  );
}
