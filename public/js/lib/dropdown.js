// Action menus (the "⋯" buttons). Trigger: [data-menu] whose value is the id
// of a template element containing the menu items. Arrow keys, Home, End and
// typing the first letters move; Esc, Tab and a click outside close.

import { openPopover } from './popover.js';

let current = null; // { trigger, menu, popover }

const itemsOf = (menu) => [...menu.querySelectorAll('[role="menuitem"]:not([disabled])')];

function close() {
  current?.popover.close();
}

function open(trigger, { last = false } = {}) {
  close();
  const tpl = document.getElementById(trigger.dataset.menu);
  if (!tpl) return;

  const popover = openPopover(trigger, {
    content: tpl.content.cloneNode(true),
    className: 'menu min-w-44 p-1',
    role: 'menu',
    label: trigger.getAttribute('aria-label') || trigger.textContent.trim() || 'Actions',
    align: 'end',
    trap: false,
    onClose: () => {
      current = null;
    },
  });
  const menu = popover.el;
  menu.querySelectorAll('button, a').forEach((el) => {
    el.classList.add('nav-item', 'w-full');
    el.setAttribute('role', 'menuitem');
    el.tabIndex = -1;
  });
  // A list with one menu for all its rows fits it to this one here (its items get their data then).
  trigger.dispatchEvent(new CustomEvent('msm:menu', { bubbles: true, detail: { menu } }));
  popover.place(); // the items changed its size
  current = { trigger, menu, popover };
  (itemsOf(menu).at(last ? -1 : 0) || menu).focus({ preventScroll: true });

  menu.addEventListener('click', (e) => {
    // Deferred to the next tick: a menu item that's a submit button (Sign Out)
    // only submits its form AFTER this handler returns, so closing right here
    // would cancel it.
    if (e.target.closest('[role="menuitem"]')) setTimeout(() => popover.close(), 0);
  });
  menu.addEventListener('pointermove', (e) => {
    const item = e.pointerType === 'mouse' && e.target.closest('[role="menuitem"]:not([disabled])');
    if (item && item !== document.activeElement) item.focus({ preventScroll: true });
  });
  menu.addEventListener('keydown', onMenuKey);
}

let typed = '';
let typedAt = 0;

function onMenuKey(e) {
  if (!current || e.ctrlKey || e.metaKey || e.altKey) return;
  const items = itemsOf(current.menu);
  const at = items.indexOf(document.activeElement);
  let to = null;
  if (e.key === 'ArrowDown') to = (at + 1) % items.length;
  else if (e.key === 'ArrowUp') to = (at <= 0 ? items.length : at) - 1;
  else if (e.key === 'Home') to = 0;
  else if (e.key === 'End') to = items.length - 1;
  else if (e.key === 'Tab') {
    e.preventDefault(); // the focus goes back to the button the menu came from
    close();
    return;
  } else if (e.key.length === 1 && e.key !== ' ') {
    typed = e.timeStamp - typedAt < 700 ? typed + e.key.toLowerCase() : e.key.toLowerCase();
    typedAt = e.timeStamp;
    const from = typed.length > 1 ? Math.max(at, 0) : at + 1;
    const order = [...items.slice(from), ...items.slice(0, from)];
    const hit = order.find((el) => el.textContent.trim().toLowerCase().startsWith(typed));
    if (hit) to = items.indexOf(hit);
  }
  if (to === null || !items[to]) return;
  e.preventDefault();
  items[to].focus();
}

/** Say on every menu button that it opens a menu, so assistive tech announces it. */
function advertise(root) {
  for (const t of root.querySelectorAll('[data-menu]')) {
    t.setAttribute('aria-haspopup', 'menu');
    if (!t.hasAttribute('aria-expanded')) t.setAttribute('aria-expanded', 'false');
  }
}
advertise(document);

document.addEventListener('click', (e) => {
  const trigger = e.target.closest('[data-menu]');
  if (!trigger) return;
  e.preventDefault();
  if (current?.trigger === trigger) close();
  else open(trigger);
});

document.addEventListener('keydown', (e) => {
  if (current || e.defaultPrevented || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return;
  const trigger = e.target.closest?.('[data-menu]');
  if (!trigger) return;
  e.preventDefault();
  open(trigger, { last: e.key === 'ArrowUp' });
});
