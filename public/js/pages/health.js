// Health page: find alerts, dismiss one or all of them. Dismissals are per user
// and never delete history. A dismissed alert leaves on the spot; the page is
// loaded again only when that is the way to the empty state, or to the alerts
// beyond the ones it shows.

import { toast } from '../lib/toast.js';
import { friendlyError } from '../lib/errors.js';
import { withBusy } from '../lib/loading.js';
import { glideFrom, leaveAndRemove } from '../lib/motion.js';

const page = document.getElementById('health-page');
if (page) init();

async function post(url, action) {
  try {
    const res = await fetch(url, { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.ok !== false) return true;
    toast(data.error || friendlyError(res, { action }), { kind: 'error' });
  } catch (err) {
    toast(friendlyError(err, { action }), { kind: 'error' });
  }
  return false;
}

function init() {
  const list = page.querySelector('[data-alert-list]');
  if (!list) return;
  const search = page.querySelector('[data-alert-search]');
  const kinds = [...page.querySelectorAll('[data-kind]')];
  const alerts = () => [...list.querySelectorAll('[data-alert-id]:not([data-leaving])')];

  function filter() {
    const words = (search?.value || '').toLowerCase().split(/\s+/).filter(Boolean);
    const on = kinds.filter((k) => k.getAttribute('aria-pressed') === 'true').map((k) => k.dataset.kind);
    let shown = 0;
    for (const el of alerts()) {
      const text = el.textContent.toLowerCase();
      const hit = (!on.length || on.includes(el.dataset.alertType)) && words.every((w) => text.includes(w));
      el.classList.toggle('hidden', !hit);
      if (hit) shown += 1;
    }
    list.classList.toggle('hidden', !shown);
    page.querySelector('[data-alert-none]').classList.toggle('hidden', shown > 0);
  }
  search?.addEventListener('input', filter);

  /** Take a dismissed alert off the page and out of every number that counts it. */
  function drop(el) {
    const total = Number(list.dataset.total) - 1;
    const rest = alerts().filter((a) => a !== el);
    if (!rest.length || total > rest.length) {
      location.reload();
      return;
    }
    list.dataset.total = String(total);
    for (const badge of document.querySelectorAll('[data-health-badge]')) badge.textContent = String(total);
    const kind = kinds.find((k) => k.dataset.kind === el.dataset.alertType);
    const left = Number(kind?.querySelector('[data-kind-count]').textContent) - 1;
    if (left > 0) kind.querySelector('[data-kind-count]').textContent = String(left);
    else kind?.remove();
    const visible = rest.filter((a) => !a.classList.contains('hidden'));
    const next = visible.find((a) => el.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING);
    const before = new Map(visible.map((a) => [a, a.getBoundingClientRect().top]));
    el.style.display = 'none'; // the rest closes the gap at once
    leaveAndRemove(el);
    glideFrom(before);
    if (!left) kinds.splice(kinds.indexOf(kind), 1);
    filter();
    (next || visible.at(-1) || page.querySelector('[data-clear-all]'))?.querySelector('[data-dismiss]')?.focus();
  }

  page.addEventListener('click', (e) => {
    const kind = e.target.closest('[data-kind]');
    if (kind) {
      kind.setAttribute('aria-pressed', String(kind.getAttribute('aria-pressed') !== 'true'));
      filter();
      return;
    }
    const clear = e.target.closest('[data-clear-all]');
    if (clear) {
      withBusy(clear, 'Dismissing…', async () => {
        if (await post('/api/alerts/clear', 'dismiss the alerts')) location.reload();
      });
      return;
    }
    const dismiss = e.target.closest('[data-dismiss]');
    if (dismiss) {
      const el = dismiss.closest('[data-alert-id]');
      withBusy(dismiss, async () => {
        if (await post(`/api/alerts/${el.dataset.alertId}/dismiss`, 'dismiss that alert')) drop(el);
      });
    }
  });
}
