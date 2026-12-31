// Tooltips for any element with data-tip="text". A mouse shows one after a
// short rest, the keyboard as soon as the control has the focus, and a finger
// by holding the control (or by tapping something that isn't a control).
// labelTips() also promotes data-tip to an accessible name on every device.

import { placeBox } from './placement.js';

const REST_MS = 350;
const HOLD_MS = 450;
const CONTROL = 'a[href], button, input, select, textarea, summary, label, [role="button"]';

let tipEl;
let currentTarget = null;
let showTimer;
let lastShownAt = 0; // neighbours within the grace window skip the wait
let waitingFor = null; // the element whose tooltip is about to show
let dismissed = null; // clicked or sent away with Esc: quiet until the mouse has left it
let heldOpen = false; // the click at the end of a long press belongs to the tooltip

function ensure() {
  if (tipEl) return tipEl;
  tipEl = document.createElement('div');
  tipEl.id = 'msm-tooltip';
  tipEl.className = 'tooltip';
  tipEl.setAttribute('role', 'tooltip');
  document.body.appendChild(tipEl);
  return tipEl;
}

// Icon-only controls carry their meaning in data-tip, which assistive tech can't
// read. Promote it to an accessible name when the element has no other label, so
// screen readers announce "Restore backup" instead of just "button".
function labelFromTip(el) {
  if (!el.dataset.tip) return;
  if (el.getAttribute('aria-label') || el.getAttribute('aria-labelledby')) return;
  if ((el.textContent || '').trim()) return;
  el.setAttribute('aria-label', el.dataset.tip);
}

export function labelTips(root = document) {
  for (const el of root.querySelectorAll('[data-tip]')) labelFromTip(el);
}

function show(target) {
  const text = target.dataset.tip;
  if (!text || !target.isConnected) return;
  hide();
  labelFromTip(target);
  const el = ensure();
  el.textContent = text;
  currentTarget = target;
  lastShownAt = Date.now();
  // Read out what the name doesn't already say.
  if (target.getAttribute('aria-label') !== text && !target.hasAttribute('aria-describedby')) {
    target.setAttribute('aria-describedby', tipEl.id);
  }
  const at = placeBox(
    target.getBoundingClientRect(),
    { width: el.offsetWidth, height: el.offsetHeight },
    { width: document.documentElement.clientWidth, height: window.innerHeight },
    { side: 'top', align: 'center', gap: 8, margin: 4, sides: true }
  );
  el.style.top = `${Math.round(at.top)}px`;
  el.style.left = `${Math.round(at.left)}px`;
  el.dataset.side = at.side;
  el.dataset.open = '';
}

function hide() {
  clearTimeout(showTimer);
  waitingFor = null;
  if (currentTarget?.getAttribute('aria-describedby') === 'msm-tooltip')
    currentTarget.removeAttribute('aria-describedby');
  currentTarget = null;
  if (tipEl) delete tipEl.dataset.open;
}

function rest(e) {
  if (e.pointerType !== 'mouse') return;
  if (currentTarget && !currentTarget.isConnected) hide(); // its row went away under the mouse
  const t = e.target.closest('[data-tip]');
  if (!t || t === currentTarget || t === waitingFor || t === dismissed) return;
  clearTimeout(showTimer);
  // Only the first tooltip of a scan waits; moving between neighbours while
  // one was just visible shows the next at once.
  if (currentTarget || Date.now() - lastShownAt < 300) show(t);
  else {
    waitingFor = t;
    showTimer = setTimeout(() => (t.matches(':hover') ? show(t) : hide()), REST_MS);
  }
}
document.addEventListener('pointerover', rest);
document.addEventListener('pointermove', rest, { passive: true }); // after a scroll the mouse may still be on it
document.addEventListener('pointerout', (e) => {
  if (e.pointerType !== 'mouse') return;
  const t = e.target.closest('[data-tip]');
  if (!t || t.contains(e.relatedTarget)) return;
  hide();
  dismissed = null;
});

document.addEventListener(
  'pointerdown',
  (e) => {
    const again = currentTarget && e.target.closest?.('[data-tip]') === currentTarget;
    hide();
    heldOpen = false;
    if (e.pointerType === 'mouse') {
      dismissed = e.target.closest('[data-tip]');
      return;
    }
    const t = e.target.closest('[data-tip]');
    if (!t || again) return;
    const control = t.matches(CONTROL) || e.target.closest(CONTROL);
    showTimer = setTimeout(
      () => {
        show(t);
        heldOpen = Boolean(control);
      },
      control ? HOLD_MS : 0
    );
  },
  true
);
for (const type of ['pointerup', 'pointercancel']) {
  document.addEventListener(type, (e) => e.pointerType !== 'mouse' && !currentTarget && clearTimeout(showTimer), true);
}
// Holding a control only explains it: letting go must not press it too.
document.addEventListener(
  'click',
  (e) => {
    if (!heldOpen) return;
    heldOpen = false;
    e.preventDefault();
    e.stopPropagation();
  },
  true
);
document.addEventListener('contextmenu', (e) => heldOpen && e.preventDefault());

document.addEventListener('focusin', (e) => {
  const t = e.target.closest('[data-tip]');
  // Not after a mouse click or a dialog handing the focus back to a clicked button.
  if (t && e.target.matches(':focus-visible')) show(t);
});
document.addEventListener('focusout', (e) => currentTarget?.contains(e.target) && hide());
document.addEventListener('scroll', () => currentTarget && hide(), true);
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  dismissed = currentTarget;
  hide();
});

// Give every server-rendered tooltipped control an accessible name up front.
labelTips();
