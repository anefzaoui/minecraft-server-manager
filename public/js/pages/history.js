// History tab: client-side event filtering and captured-log excerpt viewing.

import { openModal } from '../lib/modal.js';
import { toast } from '../lib/toast.js';
import { friendlyError } from '../lib/errors.js';
import { withBusy } from '../lib/loading.js';

const root = document.querySelector('[data-history-server]');
if (root) init();

function init() {
  // ---- Event list filters ------------------------------------------------
  const search = document.getElementById('hist-search');
  const typeSel = document.getElementById('hist-type');
  const actorSel = document.getElementById('hist-actor');
  const noMatch = document.getElementById('hist-no-match');
  const rows = [...document.querySelectorAll('[data-event-row]')];

  // Populate the type/actor dropdowns from what is actually rendered.
  if (rows.length) {
    const addOptions = (select, values) => {
      if (!select) return;
      for (const v of values) {
        const opt = document.createElement('option');
        opt.value = v;
        opt.textContent = v;
        select.appendChild(opt);
      }
    };
    addOptions(typeSel, [...new Set(rows.map((r) => r.dataset.type))].sort());
    addOptions(actorSel, [...new Set(rows.map((r) => r.dataset.actor))].sort());
  }

  function applyFilter() {
    const q = (search?.value || '').trim().toLowerCase();
    const type = typeSel?.value || '';
    const actor = actorSel?.value || '';
    let visible = 0;
    for (const row of rows) {
      const show =
        (!q || row.textContent.toLowerCase().includes(q)) &&
        (!type || row.dataset.type === type) &&
        (!actor || row.dataset.actor === actor);
      row.classList.toggle('hidden', !show);
      if (show) visible += 1;
    }
    if (noMatch) noMatch.classList.toggle('hidden', visible > 0 || !rows.length);
  }
  search?.addEventListener('input', applyFilter);
  typeSel?.addEventListener('change', applyFilter);
  actorSel?.addEventListener('change', applyFilter);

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
