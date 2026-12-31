// Modal core. Every dialog in the panel goes through this: consistent styling,
// backdrop, ESC/backdrop close, focus trap, scroll lock, stacking. On a phone a
// dialog is a sheet at the bottom of the screen that can be swiped down.
//
// openModal({ title, content, actions, size, onClose }) -> { el, body, close }
//   content: string (HTML) or Node
//   actions: array of { label, kind: 'primary'|'danger'|'default'|'ghost',
//                       onClick(ctx) - return false to keep the modal open }
//   size: 'sm' | 'md' | 'lg' | 'xl' (default 'md')
//   submitOnEnter: Enter in a one-line field presses the last action
//   guard: false lets a click outside close it even after someone typed in it

import { enhanceAll } from './select.js'; // circular with select.js - safe: both only call at runtime
import { setBusy } from './loading.js';
import { focusables, isTopLayer, lockScroll, pushLayer, rememberFocus, wasPressedOn } from './overlay.js';
import { leaveAndRemove, nudge, reducedMotion } from './motion.js';
import { iconSvg } from './icons.js';

// From sm up: on a phone the sheet is as wide as the screen.
const WIDTHS = { sm: 'sm:max-w-sm', md: 'sm:max-w-lg', lg: 'sm:max-w-3xl', xl: 'sm:max-w-6xl' };
const TYPED = 'textarea, input:not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="search"])';
let titles = 0;

export function openModal({
  title = '',
  content = '',
  actions = [],
  size = 'md',
  onClose,
  submitOnEnter = false,
  guard = true,
} = {}) {
  const giveFocusBack = rememberFocus();

  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';

  const panel = document.createElement('div');
  panel.className = `modal-panel card w-full ${WIDTHS[size] || WIDTHS.md} flex flex-col shadow-modal`;
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-modal', 'true');
  panel.dataset.layer = '';
  panel.tabIndex = -1;

  panel.innerHTML = `
    <div data-modal-head class="modal-head flex items-center gap-3 border-b border-line py-3 pl-5 pr-3">
      <h3 class="min-w-0 flex-1 truncate font-semibold"></h3>
      <button type="button" data-modal-x class="icon-btn" aria-label="Close">${iconSvg('x')}</button>
    </div>
    <div data-modal-body class="modal-body min-h-0 flex-1 overflow-y-auto p-5"></div>`;
  const heading = panel.querySelector('h3');
  heading.textContent = title;
  heading.title = title; // a cut-off title stays readable on hover
  titles += 1;
  heading.id = `modal-title-${titles}`;
  panel.setAttribute('aria-labelledby', heading.id);

  const body = panel.querySelector('[data-modal-body]');
  if (typeof content === 'string') body.innerHTML = content;
  else if (content) body.appendChild(content);
  nameFields(body);
  enhanceAll(body); // injected <select>s get the same styled picker as page ones

  const ctx = { el: panel, body, close };
  let isOpen = true;

  let footer = null;
  if (actions.length) {
    footer = document.createElement('div');
    footer.className = 'modal-foot flex flex-wrap justify-end gap-2 border-t border-line px-5 py-3.5';
    for (const action of actions) {
      const btn = document.createElement('button');
      const kinds = { primary: 'btn btn-primary', danger: 'btn btn-danger', ghost: 'btn btn-ghost', default: 'btn' };
      btn.type = 'button';
      btn.className = kinds[action.kind] || kinds.default;
      btn.textContent = action.label;
      btn.addEventListener('click', async () => {
        if (!action.onClick) return close();
        // Async work in flight: spinner on the clicked button, siblings
        // disabled - no double-submits, no soft-freeze.
        if (footer.dataset.busy) return;
        footer.dataset.busy = '1';
        const others = [...footer.querySelectorAll('button')].filter((b) => b !== btn);
        const prevDisabled = others.map((b) => b.disabled);
        others.forEach((b) => {
          b.disabled = true;
        });
        const restore = setBusy(btn, action.busyLabel);
        try {
          const result = await action.onClick(ctx);
          if (result !== false) close();
        } finally {
          delete footer.dataset.busy;
          restore();
          others.forEach((b, i) => {
            b.disabled = prevDisabled[i];
          });
          // A disabled button drops the focus: give it back unless the action put it on a field.
          if (isOpen && isTopLayer(panel) && !panel.contains(document.activeElement)) btn.focus();
        }
      });
      footer.appendChild(btn);
    }
    panel.appendChild(footer);
  }

  // ---- Typed text isn't lost to a stray click -------------------------------
  // A click outside, a swipe, or the first Esc keeps a dialog open once someone
  // has typed in it. The X, the actions and a second Esc close it.
  const before = new Map(); // field -> what it held when it got the focus
  body.addEventListener('focusin', (e) => {
    if (e.target.matches(TYPED) && !before.has(e.target)) before.set(e.target, e.target.value);
  });
  const isSearch = (el) => el.dataset.noGuard !== undefined || /^search/i.test(el.placeholder);
  const typed = () =>
    guard && [...before].some(([el, value]) => el.isConnected && !el.readOnly && !isSearch(el) && el.value !== value);
  let warned = null;
  body.addEventListener('input', () => {
    if (warned) leaveAndRemove(warned);
    warned = null;
  });
  function dismiss() {
    if (!typed()) {
      close();
      return;
    }
    nudge(panel);
    if (warned) return;
    warned = document.createElement('p');
    warned.className = 'modal-warning';
    warned.setAttribute('role', 'status');
    const keyboard = window.matchMedia('(hover: hover) and (pointer: fine)').matches;
    warned.textContent = keyboard
      ? "What you typed isn't saved yet. Press Esc again or use the X to close without it."
      : "What you typed isn't saved yet. Use the X to close without it.";
    body.after(warned);
  }

  function close(value) {
    if (!isOpen) return;
    isOpen = false;
    pop();
    unlock();
    // Exit beat: the logic below runs now, only the removal waits for the animation.
    leaveAndRemove(backdrop);
    giveFocusBack();
    if (onClose) onClose(value);
  }

  const pop = pushLayer({
    el: panel,
    trap: true,
    onEscape: () => (warned ? close() : dismiss()),
  });
  const unlock = lockScroll();

  backdrop.addEventListener('mousedown', (e) => {
    if (e.target === backdrop && isTopLayer(panel) && wasPressedOn(panel)) dismiss();
  });
  panel.querySelector('[data-modal-x]').addEventListener('click', () => close());
  swipeToClose(panel, dismiss);

  if (submitOnEnter && footer) {
    body.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.defaultPrevented || e.isComposing) return;
      if (!e.target.matches('input') || e.target.matches('[type="checkbox"], [type="radio"], [type="button"]')) return;
      e.preventDefault();
      const last = footer.lastElementChild;
      if (!last.disabled) last.click();
    });
  }

  backdrop.appendChild(panel);
  document.body.appendChild(backdrop);

  // Initial focus: querySelector returns the first match in DOCUMENT order, so
  // querying the whole panel always landed on the close-X (it precedes the
  // body). Prefer a body field, then a footer action, then anything focusable.
  const firstInput =
    body.querySelector('input:not([type="hidden"]):not([disabled]), textarea:not([disabled]), button.msm-select') ||
    (footer && footer.querySelector('button:not([disabled])')) ||
    focusables(panel)[0];
  (firstInput || panel).focus({ preventScroll: true });
  if (document.activeElement !== firstInput) panel.focus({ preventScroll: true });

  return ctx;
}

/** On a phone the sheet follows a finger that drags its title bar down, and closes past a third. */
function swipeToClose(panel, dismiss) {
  const head = panel.querySelector('[data-modal-head]');
  const sheet = window.matchMedia('(width < 40rem)');
  let startY = null;
  let moved = 0;
  head.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' || !sheet.matches || e.target.closest('button')) return;
    startY = e.clientY;
    moved = 0;
    head.setPointerCapture(e.pointerId);
  });
  head.addEventListener('pointermove', (e) => {
    if (startY === null) return;
    moved = Math.max(0, e.clientY - startY);
    panel.style.translate = `0 ${moved}px`;
  });
  const end = (e) => {
    if (startY === null) return;
    startY = null;
    const far = e.type === 'pointerup' && moved > Math.min(160, panel.offsetHeight / 3);
    if (far) dismiss();
    if (panel.parentElement?.dataset.leaving !== undefined) return; // it leaves from where the finger let go
    if (moved && !reducedMotion()) {
      panel.animate([{ translate: `0 ${moved}px` }, { translate: '0 0' }], { duration: 140, easing: 'ease-out' });
    }
    panel.style.translate = '';
  };
  head.addEventListener('pointerup', end);
  head.addEventListener('pointercancel', end);
}

let fields = 0; // labelled by nameFields, for their IDs

/** Tie each label to the field under it, so a click on it and a screen reader find the field. */
function nameFields(body) {
  for (const label of body.querySelectorAll('label:not([for])')) {
    const field = label.control ? null : label.parentElement.querySelector('input, select, textarea');
    if (!field || field.labels.length) continue;
    fields += 1;
    field.id ||= `modal-field-${fields}`;
    label.htmlFor = field.id;
  }
}
