// What everything that opens over the page shares: one stack (only the top
// layer reacts to Esc, Tab and clicks outside), one scroll lock, and focus
// that goes back to where it came from.

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

const layers = [];
const owners = new WeakMap(); // layer element -> the control that opened it

export const focusables = (root) => [...root.querySelectorAll(FOCUSABLE)].filter((el) => el.getClientRects().length);

/**
 * Put a layer on top. Returns a function that takes it off again.
 * @param {{ el: Element, owner?: Element|null, onEscape?: () => void, onOutside?: () => void, onTab?: () => void, trap?: boolean }} layer
 *   onTab: what Tab does instead of moving inside the layer
 */
export function pushLayer(layer) {
  layers.push(layer);
  if (layer.owner) owners.set(layer.el, layer.owner);
  return () => {
    const i = layers.indexOf(layer);
    if (i !== -1) layers.splice(i, 1);
  };
}

export const isTopLayer = (el) => layers.at(-1)?.el === el;

let pressed = null; // the layer that was on top when the pointer went down
/** Was this layer on top when the press began? One click outside closes one layer, not the one under it as well. */
export const wasPressedOn = (el) => pressed === el;

document.addEventListener('keydown', (e) => {
  const top = layers.at(-1);
  if (!top || e.defaultPrevented) return;
  if (e.key === 'Escape' && top.onEscape) {
    e.preventDefault();
    e.stopPropagation();
    top.onEscape();
  } else if (e.key === 'Tab' && top.onTab) {
    e.preventDefault();
    top.onTab();
  } else if (e.key === 'Tab' && top.trap) {
    const items = focusables(top.el);
    if (!items.length) {
      e.preventDefault();
      return;
    }
    const at = document.activeElement;
    const inside = top.el.contains(at);
    if (e.shiftKey ? !inside || at === items[0] || at === top.el : !inside || at === items.at(-1)) {
      e.preventDefault();
      items.at(e.shiftKey ? -1 : 0).focus();
    }
  }
});

document.addEventListener(
  'pointerdown',
  (e) => {
    const top = layers.at(-1);
    pressed = top?.el ?? null;
    if (!top?.onOutside || top.el.contains(e.target) || top.owner?.contains(e.target)) return;
    top.onOutside();
  },
  true
);

let locks = 0;

/** Keep the page behind from scrolling. Returns the function that lets go. */
export function lockScroll() {
  locks += 1;
  // html reserves the scrollbar's width (scrollbar-gutter), so nothing moves sideways.
  document.documentElement.style.overflow = 'hidden';
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    locks -= 1;
    if (!locks) document.documentElement.style.overflow = '';
  };
}

/**
 * Remember what has the focus now. Returns a function that gives it back,
 * also when that was an item of a menu that has closed since (its button gets it).
 */
export function rememberFocus() {
  const el = document.activeElement;
  const menu = el?.closest?.('[data-layer]');
  const owner = menu && owners.get(menu);
  return () => {
    const target = [el, owner, el?.id && document.getElementById(el.id)].find(
      (t) => t?.isConnected && t !== document.body && t.getClientRects().length && !t.closest('[data-leaving]')
    );
    target?.focus({ preventScroll: true });
  };
}
