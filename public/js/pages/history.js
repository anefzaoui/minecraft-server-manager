// History tab: the captured log of an event. The list itself is a data table (lib/dataTable.js).

import { openModal } from '../lib/modal.js';
import { toast } from '../lib/toast.js';
import { friendlyError } from '../lib/errors.js';
import { withBusy } from '../lib/loading.js';

const root = document.querySelector('[data-history-server]');
if (root) init();

function init() {
  // ---- Captured log excerpts ----------------------------------------------
  document.querySelectorAll('[data-event-log]').forEach((btn) => {
    btn.addEventListener('click', () =>
      withBusy(btn, async () => {
        try {
          const res = await fetch(`/api/events/${btn.dataset.eventId}/excerpt`);
          if (!res.ok) throw new Error(friendlyError(res, { action: 'load the captured log' }));
          const text = await res.text();
          const pre = document.createElement('pre');
          pre.className =
            'console max-h-[65vh] overflow-auto whitespace-pre-wrap break-words p-3 text-xs leading-relaxed';
          pre.textContent = text || '(empty excerpt)';
          openModal({
            title: 'Captured Log Excerpt',
            size: 'lg',
            content: pre,
            actions: [
              {
                label: 'Copy',
                kind: 'ghost',
                onClick: () => {
                  copyToClipboard(text, 'Excerpt copied to clipboard.');
                  return false;
                },
              },
              { label: 'Close', kind: 'primary' },
            ],
          });
        } catch (err) {
          toast(err.message, { kind: 'error' });
        }
      })
    );
  });
}

async function copyToClipboard(text, message) {
  if (await window.CD.copyText(text)) toast(message);
}
