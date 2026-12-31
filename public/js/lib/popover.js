// A panel anchored to a control: menus, picker lists, filter panels. It keeps
// next to its anchor while the page scrolls, closes on Esc and on a click
// outside, and hands the focus back.
//
// openPopover(anchor, { content, className, role, label, align, matchWidth, trap, tabCloses, onClose })
//   -> { el, close, place }
//   tabCloses: Tab closes it, as in a native select, instead of moving inside it

import { pushLayer, rememberFocus } from './overlay.js';
import { placeBox } from './placement.js';
import { leaveAndRemove } from './motion.js';

export function openPopover(
  anchor,
  {
    content,
    className = '',
    role = 'dialog',
    label = '',
    align = 'start',
    matchWidth = false,
    trap = true,
    tabCloses = false,
    onClose = null,
  } = {}
) {
  const giveFocusBack = rememberFocus();
  const el = document.createElement('div');
  el.className = `popover card ${className}`;
  el.dataset.layer = '';
  el.setAttribute('role', role);
  if (label) el.setAttribute('aria-label', label);
  el.tabIndex = -1;
  if (content) el.append(content);
  if (matchWidth) el.style.minWidth = `${Math.min(anchor.offsetWidth, window.innerWidth - 16)}px`;
  document.body.append(el);

  function place() {
    if (!anchor.isConnected) return close();
    const r = anchor.getBoundingClientRect();
    if (r.bottom < 0 || r.top > window.innerHeight) return close();
    el.style.maxHeight = '';
    // offsetWidth and not getBoundingClientRect: the entrance is scaling the box right now.
    const box = { width: el.offsetWidth, height: el.offsetHeight };
    const at = placeBox(r, box, { width: document.documentElement.clientWidth, height: window.innerHeight }, { align });
    el.style.left = `${Math.round(at.left)}px`;
    el.style.top = `${Math.round(at.top)}px`;
    if (box.height > at.maxHeight) el.style.maxHeight = `${Math.floor(at.maxHeight)}px`;
    el.style.transformOrigin = `${align === 'end' ? 'right' : 'left'} ${at.side === 'bottom' ? 'top' : 'bottom'}`;
    return undefined;
  }

  let frame = 0;
  const onMove = (e) => {
    if (e.type === 'scroll' && e.target instanceof Node && el.contains(e.target)) return;
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(place);
  };

  let open = true;
  function close({ focus = true } = {}) {
    if (!open) return;
    open = false;
    pop();
    cancelAnimationFrame(frame);
    document.removeEventListener('scroll', onMove, true);
    window.removeEventListener('resize', onMove);
    const hadFocus = el.contains(document.activeElement) || document.activeElement === document.body;
    if (anchor.hasAttribute('aria-expanded')) anchor.setAttribute('aria-expanded', 'false');
    leaveAndRemove(el);
    if (focus && hadFocus) giveFocusBack();
    onClose?.();
  }

  const pop = pushLayer({
    el,
    owner: anchor,
    trap,
    onEscape: close,
    onOutside: close,
    onTab: tabCloses ? () => close() : undefined,
  });
  document.addEventListener('scroll', onMove, true);
  window.addEventListener('resize', onMove);
  if (anchor.hasAttribute('aria-expanded')) anchor.setAttribute('aria-expanded', 'true');
  place();
  return { el, close, place };
}
