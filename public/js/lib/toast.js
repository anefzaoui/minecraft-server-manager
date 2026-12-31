// Toast notifications. One host, stacked, auto-dismiss, screen-reader friendly.
// Usage: toast('Saved.'); toast('Boom.', { kind: 'error', timeout: 8000 });
//        toast('Row hidden.', { action: { label: 'Undo', onClick } });
// The timer waits while someone points at a toast or has the focus in it, and a
// finger can push one off to the side.

import { iconSvg } from './icons.js';
import { glideFrom, leaveAndRemove } from './motion.js';

const MAX_SHOWN = 4;
let host;

function ensureHost() {
  if (host) return host;
  host = document.getElementById('toasts');
  if (!host) {
    host = document.createElement('div');
    host.id = 'toasts';
    // z-[65]: above modals (60) - errors fired from modal actions must be
    // readable - below tooltips (70). See the stacking scale in input.css.
    host.className =
      'fixed bottom-[calc(1rem+env(safe-area-inset-bottom))] right-[calc(1rem+env(safe-area-inset-right))] z-[65] flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-2';
    document.body.appendChild(host);
  }
  host.setAttribute('role', 'status');
  host.setAttribute('aria-live', 'polite');
  return host;
}

// Borders go through the semantic tokens (one tokening scheme for the family).
const KIND = {
  success: { border: 'border-ok/40', icon: iconSvg('check', 'size-4 mt-0.5 shrink-0 text-ok') },
  error: { border: 'border-danger/40', icon: iconSvg('cross', 'size-4 mt-0.5 shrink-0 text-danger') },
  warn: { border: 'border-warn/40', icon: iconSvg('warn', 'size-4 mt-0.5 shrink-0 text-warn') },
  info: { border: 'border-link/40', icon: iconSvg('info', 'size-4 mt-0.5 shrink-0 text-link') },
};

const shown = () => [...host.children].filter((el) => el.dataset.leaving === undefined);

/** Take a toast out and let the ones left over glide into its place. */
function take(el) {
  const before = new Map(shown().map((t) => [t, t.getBoundingClientRect().top]));
  const at = el.getBoundingClientRect();
  // Out of the flow first, so the others can close up while it fades.
  Object.assign(el.style, {
    position: 'fixed',
    top: `${at.top}px`,
    left: `${at.left}px`,
    width: `${at.width}px`,
    translate: 'none',
  });
  leaveAndRemove(el);
  glideFrom(before);
}

export function toast(message, { kind = 'success', timeout = 4500, action = null } = {}) {
  const h = ensureHost();
  const meta = KIND[kind] || KIND.success;

  // The same message again: count it on the toast that is there.
  const same = shown().find((t) => t.dataset.key === `${kind}:${message}`);
  if (same && !action) {
    same.repeat();
    return same.dismiss;
  }

  const el = document.createElement('div');
  el.className = `toast card flex items-start gap-2.5 p-3 text-sm shadow-overlay ${meta.border}`;
  el.dataset.key = `${kind}:${message}`;
  if (kind === 'error') el.setAttribute('role', 'alert');
  el.innerHTML = `${meta.icon}<span class="min-w-0 flex-1 break-words"></span>
    <button type="button" class="icon-btn -my-1.5 -mr-1.5" aria-label="Dismiss">${iconSvg('x', 'size-3.5')}</button>`;
  el.querySelector('span').textContent = message;
  const close = el.querySelector('button');

  let timer;
  let left = timeout;
  let startedAt = 0;
  const pause = () => {
    if (!timer) return;
    clearTimeout(timer);
    timer = null;
    left -= Date.now() - startedAt;
  };
  const start = () => {
    if (timer || timeout <= 0) return;
    startedAt = Date.now();
    timer = setTimeout(dismiss, left);
  };
  const resume = () => {
    if (el.matches(':hover, :focus-within')) return;
    left = Math.max(left, 1200); // time to read on after looking away
    start();
  };
  const dismiss = () => {
    clearTimeout(timer);
    if (el.isConnected && el.dataset.leaving === undefined) take(el);
  };
  let times = 1;
  el.dismiss = dismiss;
  el.repeat = () => {
    times += 1;
    let badge = el.querySelector('[data-toast-times]');
    if (!badge) {
      badge = document.createElement('span');
      badge.dataset.toastTimes = '';
      badge.className = 'badge shrink-0';
      close.before(badge);
    }
    badge.textContent = `×${times}`;
    pause();
    left = timeout;
    resume();
  };

  if (action) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-sm -my-1 shrink-0';
    btn.textContent = action.label;
    btn.addEventListener('click', () => {
      dismiss();
      action.onClick?.();
    });
    close.before(btn);
  }

  close.addEventListener('click', dismiss);
  el.addEventListener('pointerenter', pause);
  el.addEventListener('pointerleave', resume);
  el.addEventListener('focusin', pause);
  el.addEventListener('focusout', () => setTimeout(resume, 0));
  swipeAway(el, { pause, resume, dismiss });

  const before = new Map(shown().map((t) => [t, t.getBoundingClientRect().top]));
  h.appendChild(el);
  glideFrom(before);
  start();
  // Cap the stack: a burst of completions must not pile toasts past the
  // viewport. An error is the last to be pushed out.
  while (shown().length > MAX_SHOWN) {
    const rest = shown().slice(0, -1);
    take(rest.find((t) => t.getAttribute('role') !== 'alert') || rest[0]);
  }
  return dismiss;
}

function swipeAway(el, { pause, resume, dismiss }) {
  let startX = null;
  let moved = 0;
  el.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' || e.target.closest('button')) return;
    startX = e.clientX;
    moved = 0;
    pause();
    el.setPointerCapture(e.pointerId);
  });
  el.addEventListener('pointermove', (e) => {
    if (startX === null) return;
    moved = e.clientX - startX;
    el.style.translate = `${moved}px 0`;
    el.style.opacity = String(Math.max(0.2, 1 - Math.abs(moved) / 240));
  });
  const end = () => {
    if (startX === null) return;
    startX = null;
    if (Math.abs(moved) > 80) {
      dismiss();
      return;
    }
    el.style.translate = '';
    el.style.opacity = '';
    resume();
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
}

// Declarative hook: any element with data-toast pops a toast on click (used by
// the UI preview; real actions replace these handlers as features are wired).
document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-toast]');
  if (t) toast(t.dataset.toast, { kind: t.dataset.toastKind || 'success' });
});
