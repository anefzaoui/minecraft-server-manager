// Button loading states. Every click that kicks off an async request must
// show pending feedback ON the control itself - a spinner (plus optional
// label swap) and a disabled state - so the UI never soft-freezes.
//
//   const restore = setBusy(btn, 'Starting…');  // manual control
//   ...await work...
//   restore();
//
//   await withBusy(btn, () => api(...));         // scoped, always restores
//   await withBusy(btn, 'Saving…', () => api(...));
//
//   flashDone(btn);                              // a short check mark: it worked

import { escapeHtml } from './format.js';
import { iconSvg } from './icons.js';

const SPINNER =
  '<svg class="icon size-4 shrink-0 animate-spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>';

const flashes = new WeakMap(); // control -> takes its running check mark away

/**
 * Put a button (or chip/link) into a busy state. Returns a restore function.
 * Safe to call on an already-busy control - returns a no-op restorer so the
 * first caller keeps ownership.
 */
export function setBusy(el, label) {
  if (!el || el.dataset.busy) return () => {};
  flashes.get(el)?.();
  el.dataset.busy = '1';
  const hadDisabled = el.disabled === true;
  const hadFocus = document.activeElement === el; // a disabled button drops it
  const prevHtml = el.innerHTML;
  // Freeze the current width so short labels ("Stop" → spinner) don't make
  // the layout jump under the cursor.
  const w = el.offsetWidth;
  if (w) el.style.minWidth = `${w}px`;
  el.disabled = true;
  el.setAttribute('aria-busy', 'true');
  el.innerHTML = label ? `${SPINNER}<span>${escapeHtml(label)}</span>` : SPINNER;
  return () => {
    if (!el.isConnected && !prevHtml) return;
    delete el.dataset.busy;
    el.innerHTML = prevHtml;
    el.disabled = hadDisabled;
    el.removeAttribute('aria-busy');
    el.style.minWidth = '';
    if (hadFocus && el.isConnected && document.activeElement === document.body) el.focus({ preventScroll: true });
  };
}

/** Run an async fn with the control busy; always restores, rethrows errors. */
export async function withBusy(el, labelOrFn, maybeFn) {
  const label = typeof labelOrFn === 'string' ? labelOrFn : undefined;
  const fn = typeof labelOrFn === 'function' ? labelOrFn : maybeFn;
  const restore = setBusy(el, label);
  try {
    return await fn();
  } finally {
    restore();
  }
}

/**
 * Show on the control itself that its action worked: its icon (or, with a
 * label, its whole content) turns into a check for a moment. The control keeps
 * working and its width stays.
 */
export function flashDone(el, label) {
  if (!el || !el.isConnected || el.dataset.busy) return;
  flashes.get(el)?.();
  const old = label ? [...el.childNodes] : [el.querySelector('svg')].filter(Boolean);
  const mark = document.createElement('span');
  mark.className = 'done-mark inline-flex items-center gap-2';
  mark.innerHTML = `${iconSvg('check', 'size-4 shrink-0')}${label ? `<span>${escapeHtml(label)}</span>` : ''}`;
  if (el.offsetWidth) el.style.minWidth = `${el.offsetWidth}px`;
  if (old.length) {
    old[0].before(mark);
    for (const node of old) node.remove();
  } else el.prepend(mark);
  const back = () => {
    clearTimeout(timer);
    flashes.delete(el);
    el.style.minWidth = '';
    if (mark.isConnected) mark.replaceWith(...old); // gone already: the page drew something new
  };
  const timer = setTimeout(back, 1500);
  flashes.set(el, back);
}
