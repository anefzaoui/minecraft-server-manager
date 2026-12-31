// Global task tray: running tasks (pack installs, backups, upgrades…) stay
// visible from ANY page with live progress - surviving navigation, unlike the
// per-action modal. Polls /api/tasks; hidden when idle.
import { toast } from './toast.js';
import { taskBadge } from './taskBadge.js';

const mount = document.getElementById('task-tray');
if (mount) init();

function init() {
  const btn = mount.querySelector('button');
  const badge = mount.querySelector('[data-task-count]');
  const ring = mount.querySelector('[data-task-ring]');
  const panel = mount.querySelector('[data-task-panel]');
  const list = mount.querySelector('[data-task-list]');
  const known = new Map(); // id -> last seen state (for completion toasts)
  let open = false;
  let latest = [];
  // Failed tasks somebody has looked at, on every page of this browser.
  const SEEN = 'msm-tasks-seen';
  const seen = new Set();
  try {
    JSON.parse(localStorage.getItem(SEEN) || '[]').forEach((id) => seen.add(id));
  } catch {
    /* unreadable or blocked: they count again */
  }

  function showBadge() {
    if (open) {
      for (const t of latest) if (t.state === 'failed') seen.add(t.id);
      const kept = latest.filter((t) => seen.has(t.id)).map((t) => t.id);
      try {
        localStorage.setItem(SEEN, JSON.stringify(kept));
      } catch {
        /* blocked: for this page only */
      }
    }
    const { running, failed, count, label } = taskBadge(latest, seen);
    badge.textContent = String(count);
    badge.classList.toggle('hidden', count === 0);
    badge.classList.toggle('grid', count > 0);
    badge.classList.toggle('bg-grass-600', failed === 0);
    badge.classList.toggle('bg-redstone-500', failed > 0);
    btn.setAttribute('aria-label', label);
    ring.classList.toggle('hidden', running === 0);
  }

  const setOpen = (v) => {
    open = v;
    panel.classList.toggle('hidden', !open);
    btn.setAttribute('aria-expanded', String(open));
    if (open) showBadge();
  };
  btn.setAttribute('aria-expanded', 'false');
  btn.setAttribute('aria-haspopup', 'true');
  btn.addEventListener('click', () => setOpen(!open));
  document.addEventListener('click', (e) => {
    if (open && !mount.contains(e.target)) setOpen(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && open) {
      setOpen(false);
      btn.focus();
    }
  });

  async function poll() {
    let data;
    try {
      const res = await fetch('/api/tasks');
      data = await res.json();
    } catch {
      schedule(8000);
      return;
    }
    const tasks = data.tasks || [];
    const running = tasks.filter((t) => t.state === 'running');

    // Completion notifications for tasks we watched go by.
    for (const t of tasks) {
      const prev = known.get(t.id);
      // The larger task a part belongs to says how it went, once.
      if (prev === 'running' && t.state !== 'running' && !t.part) {
        // Titles end in an ellipsis while running ("Backing up Alpha…").
        const name = t.title.replace(/…$/, '');
        toast(t.state === 'done' ? `${name} finished.` : `${name} failed.${t.error ? ` ${t.error}` : ''}`, {
          kind: t.state === 'done' ? 'success' : 'error',
          timeout: 7000,
        });
      }
      known.set(t.id, t.state);
    }

    mount.classList.toggle('hidden', tasks.length === 0);
    latest = tasks;
    showBadge();

    // Rebuilding every poll resets the open panel's scroll mid-read - keep it.
    const scrollTop = list.scrollTop;
    list.innerHTML = '';
    for (const t of tasks) {
      const row = document.createElement('div');
      row.className = 'space-y-1 border-b border-line p-3 text-sm last:border-0';
      const pct = t.percent != null ? t.percent : t.state === 'running' ? null : 100;
      row.innerHTML = `
        <div class="flex items-center gap-2">
          <span class="min-w-0 flex-1 truncate font-medium"></span>
          <span class="shrink-0 text-[11px] ${t.state === 'failed' ? 'text-danger' : t.state === 'done' ? 'text-ok' : 'text-ink-faint'}">
            ${t.state === 'running' ? `${Math.round(t.elapsedMs / 1000)}s` : t.state}
          </span>
        </div>
        <div class="truncate text-xs text-ink-faint" data-step></div>
        <div class="meter h-1.5 ${pct === null ? 'meter-indeterminate' : ''}"><div class="${t.state === 'failed' ? 'bg-redstone-500' : 'bg-grass-500'}" style="width:${pct === null ? 25 : Math.max(4, pct)}%"></div></div>`;
      row.querySelector('.font-medium').textContent = t.title;
      row.querySelector('[data-step]').textContent = t.step || '';
      list.appendChild(row);
    }
    list.scrollTop = scrollTop;
    if (!tasks.length && open) setOpen(false);
    schedule(running.length ? 2500 : 10000);
  }

  let timer;
  function schedule(ms) {
    clearTimeout(timer);
    timer = setTimeout(poll, ms);
  }
  poll();
}
