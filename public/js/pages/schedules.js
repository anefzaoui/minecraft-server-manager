// Schedules page: the New Schedule dialog (how often in plain choices, with the next runs),
// enable/disable toggle, delete, and edit.

import { toast } from '../lib/toast.js';
import { friendlyError } from '../lib/errors.js';
import { openModal } from '../lib/modal.js';
import { confirmDialog } from '../lib/confirm.js';
import { withBusy } from '../lib/loading.js';
import { formatDateTime, panelTimezone, timezoneName } from '../lib/datetime.js';
import { escapeHtml } from '../lib/format.js';
import { fieldError, showErrors } from '../lib/forms.js';
import { reveal } from '../lib/motion.js';
import { HOUR_STEPS, fromCron, toCron } from '../lib/cronForm.js';

// Whether the panel's own tasks are shown, in this browser.
const ownShown = {
  get: () => {
    try {
      return localStorage.getItem('msm-own-schedules') === '1';
    } catch {
      return false;
    }
  },
  set: (on) => {
    try {
      localStorage.setItem('msm-own-schedules', on ? '1' : '0');
    } catch {} // a blocked store only means it isn't remembered
  },
};
const dataEl = document.getElementById('msm-schedule-data');
if (dataEl) init();

function readJson(attr) {
  try {
    return JSON.parse(dataEl.dataset[attr] || '[]');
  } catch {
    return [];
  }
}

function init() {
  const servers = readJson('servers');
  const taskTypes = readJson('taskTypes');

  document.getElementById('schedule-new')?.addEventListener('click', () => scheduleModal({ servers, taskTypes }));

  const own = document.getElementById('schedules-own');
  if (own) {
    const list = document.getElementById('schedules-own-list');
    own.checked = ownShown.get();
    list.hidden = !own.checked;
    own.addEventListener('change', () => {
      ownShown.set(own.checked);
      reveal(list, own.checked);
    });
  }

  document.addEventListener('click', async (e) => {
    const row = e.target.closest('[data-schedule-row]');
    if (!row) return;

    const delBtn = e.target.closest('[data-schedule-delete]');
    if (delBtn) {
      const ok = await confirmDialog({
        title: 'Delete this schedule?',
        message: `${row.dataset.task} on ${row.dataset.serverId ? row.dataset.server : 'the whole panel'} no longer runs. This can't be undone.`,
        detail: row.dataset.repeats,
        confirmLabel: 'Delete',
        danger: true,
      });
      if (!ok) return;
      await withBusy(delBtn, async () => {
        const res = await fetch(`/api/schedules/${row.dataset.scheduleId}`, { method: 'DELETE' });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.ok !== false) {
          toast('Schedule deleted.');
          const tbody = row.closest('tbody');
          row.remove();
          if (tbody && !tbody.querySelector('[data-schedule-row]')) setTimeout(() => location.reload(), 600);
        } else {
          toast(data.error || friendlyError(res, { action: 'delete that schedule' }), { kind: 'error' });
        }
      });
    } else if (e.target.closest('[data-schedule-edit]')) {
      let payload = {};
      try {
        payload = JSON.parse(row.dataset.payload || '{}');
      } catch {}
      scheduleModal({
        servers,
        taskTypes,
        edit: {
          id: row.dataset.scheduleId,
          serverId: row.dataset.serverId || '',
          taskType: row.dataset.taskType,
          cron: row.dataset.cron,
          payload,
        },
      });
    }
  });

  // Toggle: the checkbox is the source of truth; revert it if the API fails.
  document.addEventListener('change', async (e) => {
    const input = e.target.closest('[data-schedule-toggle]');
    if (!input) return;
    const row = input.closest('[data-schedule-row]');
    const enabled = input.checked;
    input.disabled = true; // lock the toggle in flight - keeps the switch visual
    try {
      const res = await fetch(`/api/schedules/${row.dataset.scheduleId}/toggle`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.ok === false)
        throw new Error(data.error || friendlyError(res, { action: 'update that schedule' }));
      input.closest('td').dataset.text = enabled ? 'On' : 'Off'; // what the table filters by
      toast(`Schedule ${enabled ? 'enabled' : 'disabled'}.`);
    } catch (err) {
      input.checked = !enabled;
      toast(err.message, { kind: 'error', timeout: 8000 });
    } finally {
      input.disabled = false;
    }
  });
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const option = (value, label, attrs = '') =>
  `<option value="${escapeHtml(value)}"${attrs}>${escapeHtml(label)}</option>`;

function scheduleModal({ servers, taskTypes, edit = null }) {
  const content = document.createElement('div');
  content.innerHTML = `
    <div>
      <label class="label" for="sc-type">Task</label>
      <select class="input" id="sc-type" data-label="Task">
        ${taskTypes.map((t) => option(t.value, t.label, ` data-desc="${t.serverScoped ? 'On one server' : 'For the whole panel'}"`)).join('')}
      </select>
    </div>
    <div class="mt-3" data-sc-part="server">
      <label class="label" for="sc-server">Server</label>
      <select class="input" id="sc-server" data-label="Server">
        ${servers.length === 1 ? '' : option('', 'Pick a Server')}
        ${servers.map((s) => option(s.id, s.name, s.asleep ? ' data-desc="Sleeping"' : '')).join('')}
      </select>
    </div>
    <div class="mt-3" data-sc-part="command">
      <label class="label" for="sc-command">Console command</label>
      <input class="input font-mono" id="sc-command" placeholder="say Server restarts in 5 minutes" autocomplete="off" spellcheck="false">
    </div>
    <div class="mt-3" data-sc-part="shrink">
      <label class="flex cursor-pointer items-start gap-2 text-sm"><input type="checkbox" class="msm-check mt-0.5" id="sc-shrink">
        <span>Shrink the World After Each Backup <span class="block text-xs text-ink-faint">Removes chunks hardly anyone visited. Only happens while the server is stopped.</span></span></label>
    </div>
    <div class="mt-3 grid grid-cols-1 items-start gap-3 sm:grid-cols-2">
      <div>
        <label class="label" for="sc-repeat">How Often</label>
        <select class="input" id="sc-repeat" data-label="How often">
          ${option('hour', 'Every Hour')}${option('hours', 'Every Few Hours')}${option('day', 'Every Day')}${option('week', 'Every Week')}${option('month', 'Every Month')}${option('custom', 'Custom (Cron Expression)')}
        </select>
      </div>
      <div data-sc-part="hours">
        <label class="label" for="sc-hours">Hours in Between</label>
        <select class="input" id="sc-hours" data-label="Hours in between">${HOUR_STEPS.map((n) => option(n, `${n} Hours`)).join('')}</select>
      </div>
      <div data-sc-part="weekday">
        <label class="label" for="sc-weekday">Day</label>
        <select class="input" id="sc-weekday" data-label="Day">${[1, 2, 3, 4, 5, 6, 0].map((d) => option(d, WEEKDAYS[d])).join('')}</select>
      </div>
      <div data-sc-part="day">
        <label class="label" for="sc-day">Day of the Month</label>
        <input class="input" type="number" id="sc-day" min="1" max="31" value="1" data-stepper>
      </div>
      <div data-sc-part="time">
        <label class="label" for="sc-time">Time</label>
        <input class="input" type="time" id="sc-time" value="04:00">
      </div>
      <div data-sc-part="minute">
        <label class="label" for="sc-minute">Minutes Past the Hour</label>
        <input class="input" type="number" id="sc-minute" min="0" max="59" value="0" data-stepper>
      </div>
    </div>
    <div class="mt-3" data-sc-part="cron">
      <label class="label" for="sc-cron">Cron expression</label>
      <input class="input font-mono" id="sc-cron" placeholder="0 4 * * *" autocomplete="off" spellcheck="false">
      <p class="help">Five fields: minute, hour, day of the month, month, and weekday. For example, <b class="font-mono">0 4 * * *</b> is every day at 04:00.</p>
    </div>
    <div class="mt-3 rounded-md border border-line bg-raised p-2.5 text-xs" data-sc-preview aria-live="polite"><span class="text-ink-faint">Looking up the next runs…</span></div>`;

  const f = (id) => content.querySelector(`#sc-${id}`);
  const part = (name) => content.querySelector(`[data-sc-part="${name}"]`);
  const preview = content.querySelector('[data-sc-preview]');

  const start = edit ? fromCron(edit.cron) : { repeat: 'day' };
  if (edit) {
    f('type').value = edit.taskType;
    f('server').value = edit.serverId || '';
    f('command').value = edit.payload?.command || '';
    f('shrink').checked = Boolean(edit.payload?.shrink);
  }
  for (const key of ['repeat', 'hours', 'weekday', 'day', 'time', 'minute', 'cron']) {
    if (start[key] !== undefined) f(key).value = start[key];
  }

  const typeMeta = () => taskTypes.find((t) => t.value === f('type').value) || {};
  const canShrink = () => ['backup', 'backup-all'].includes(f('type').value);
  const NEEDS = {
    hour: ['minute'],
    hours: ['hours', 'minute'],
    day: ['time'],
    week: ['weekday', 'time'],
    month: ['day', 'time'],
    custom: ['cron'],
  };
  function sync({ animate = true } = {}) {
    const needs = NEEDS[f('repeat').value];
    for (const name of ['hours', 'weekday', 'day', 'time', 'minute', 'cron']) {
      reveal(part(name), needs.includes(name), { animate: animate && needs.includes(name) });
    }
    const show = { server: Boolean(typeMeta().serverScoped), command: f('type').value === 'rcon', shrink: canShrink() };
    for (const [name, on] of Object.entries(show)) reveal(part(name), on, { animate });
  }

  const chosen = () =>
    toCron(
      Object.fromEntries(['repeat', 'hours', 'weekday', 'day', 'time', 'minute', 'cron'].map((k) => [k, f(k).value]))
    );
  let wait;
  let turn = 0; // an older answer must not replace a newer one
  async function drawPreview() {
    const now = ++turn;
    const { cron } = chosen();
    if (!cron) {
      preview.innerHTML = '<span class="text-ink-faint">The next runs show up here.</span>';
      return;
    }
    let html;
    try {
      const res = await fetch(`/api/schedules/preview?cron=${encodeURIComponent(cron)}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        html = `<span class="text-danger">${escapeHtml(data.error || friendlyError(res, { action: 'check that expression' }))}</span>`;
      } else {
        if (now === turn) fieldError(f('cron'));
        html = `
          <div class="flex flex-wrap items-baseline justify-between gap-x-3"><b class="font-medium text-ink">${escapeHtml(data.text || 'Next runs')}</b>
            <span class="text-ink-faint">Times are in ${escapeHtml(timezoneName(panelTimezone(), data.runs[0]))}.</span></div>
          <ul class="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 tabular-nums text-ink-soft">${data.runs.map((iso) => `<li>${escapeHtml(formatDateTime(iso))}</li>`).join('')}</ul>`;
      }
    } catch {
      html =
        '<span class="text-ink-faint">The next runs can\'t be shown right now, because the panel could not be reached.</span>';
    }
    if (now === turn) preview.innerHTML = html;
  }
  content.addEventListener('change', (e) => {
    if (['sc-type', 'sc-repeat'].includes(e.target.id)) sync();
  });
  content.addEventListener('input', () => {
    clearTimeout(wait);
    wait = setTimeout(drawPreview, 250);
  });
  // A picker's choice is a change without typing.
  content.addEventListener('change', () => {
    clearTimeout(wait);
    drawPreview();
  });

  /** What to save, or null after showing what is missing beside its field. */
  function collect() {
    const taskType = f('type').value;
    const scoped = Boolean(typeMeta().serverScoped);
    const when = chosen();
    const command = f('command').value.trim();
    const errors = {
      'sc-server': scoped && !f('server').value ? 'Pick the server this runs on.' : '',
      'sc-command': taskType === 'rcon' && !command ? 'Enter the command to run.' : '',
      ...Object.fromEntries(
        ['minute', 'day', 'time', 'cron'].map((k) => [`sc-${k}`, when.field === k ? when.error : ''])
      ),
    };
    showErrors(content, errors);
    if (Object.values(errors).some(Boolean)) return null;
    const payload = {};
    if (taskType === 'rcon') payload.command = command;
    if (canShrink() && f('shrink').checked) payload.shrink = true;
    return {
      serverId: scoped ? f('server').value : null,
      taskType,
      cron: when.cron,
      payload,
    };
  }

  sync({ animate: false });
  drawPreview();
  openModal({
    title: edit ? 'Edit Schedule' : 'New Schedule',
    content,
    submitOnEnter: true,
    actions: [
      { label: 'Cancel', kind: 'ghost' },
      {
        label: edit ? 'Save Changes' : 'Create Schedule',
        kind: 'primary',
        busyLabel: edit ? 'Saving…' : 'Creating…',
        onClick: async () => {
          const body = collect();
          if (!body) return false;
          try {
            const res = await fetch(edit ? `/api/schedules/${edit.id}` : '/api/schedules', {
              method: edit ? 'PUT' : 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(body),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || data.ok === false) {
              const message = data.error || friendlyError(res, { action: 'save that schedule' });
              if (res.status !== 400 || f('repeat').value !== 'custom') throw new Error(message);
              showErrors(content, { 'sc-cron': message });
              return false;
            }
            toast(edit ? 'Schedule updated.' : 'Schedule created.');
            // One of the panel's own kind is shown, or it would seem to be lost.
            if (typeMeta().own) ownShown.set(true);
            setTimeout(() => location.reload(), 600);
          } catch (err) {
            toast(err instanceof TypeError ? friendlyError(err, { action: 'save that schedule' }) : err.message, {
              kind: 'error',
              timeout: 9000,
            });
            return false;
          }
        },
      },
    ],
  });
}
