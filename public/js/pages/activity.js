// Activity page: the captured log of an event. The list is a data table the
// server pages (lib/dataTable.js, src/events/activityQuery.js).

import { toast } from '../lib/toast.js';
import { friendlyError } from '../lib/errors.js';
import { openModal } from '../lib/modal.js';
import { setBusy } from '../lib/loading.js';
import { formatDateTimeShort } from '../lib/datetime.js';

// On phones the time shares one line with the server and who did it.
for (const time of document.querySelectorAll('[data-ts-short]')) {
  time.textContent = formatDateTimeShort(time.dataset.tsShort);
}

document.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-event-excerpt]');
  if (!btn) return;
  const id = btn.dataset.eventId;
  const restore = setBusy(btn); // icon-sized button - spinner only
  try {
    const res = await fetch(`/api/events/${id}/excerpt`);
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || friendlyError(res, { action: 'open the captured log' }));
    }
    const text = await res.text();
    const content = document.createElement('div');
    const pre = document.createElement('pre');
    pre.className = 'console max-h-[60vh] overflow-y-auto whitespace-pre-wrap p-3 text-[11px] leading-relaxed';
    pre.textContent = text;
    content.appendChild(pre);
    openModal({
      title: `Captured Log: ${btn.dataset.eventType || `Event #${id}`}`,
      content,
      size: 'lg',
      actions: [{ label: 'Close', kind: 'ghost' }],
    });
  } catch (err) {
    toast(err.message, { kind: 'error', timeout: 8000 });
  } finally {
    restore();
  }
});
