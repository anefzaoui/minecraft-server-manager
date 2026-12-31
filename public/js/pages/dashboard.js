// Dashboard: live card hydration (/api/servers/live), Docker status, sort,
// grid/list view toggle.

import { byPlace } from '../lib/cardOrder.js';
import { fmtBytes } from '../lib/format.js';
import { reducedMotion } from '../lib/motion.js';

const grid = document.getElementById('server-grid');
const sortSel = document.getElementById('server-sort');
const placeOf = new Map(); // card -> its place in every order

// Docker status hydrates on every dashboard, including the first-run empty state
// (which has no server grid, so init() below doesn't run).
hydrateDocker();

if (grid && sortSel) init();

function init() {
  // ---- Sort: each card knows its place in every order (data-at). The address
  // keeps the choice, so a reload or a link shows the same. ----
  const cards = [...grid.querySelectorAll('[data-at]')];
  for (const card of cards) placeOf.set(card, JSON.parse(card.dataset.at));
  sortSel.addEventListener('change', () => {
    const key = sortSel.value;
    const before = new Map(cards.map((card) => [card, card.getBoundingClientRect()]));
    const order = byPlace(key);
    cards.sort((a, b) => order(placeOf.get(a), placeOf.get(b)));
    document.getElementById('server-list-head').after(...cards);
    glide(before);
    const url = new URL(location.href);
    url.searchParams.set('sort', key);
    history.replaceState(null, '', url);
  });

  // ---- Grid / list view (persisted) ----
  const btnGrid = document.getElementById('view-grid');
  const btnList = document.getElementById('view-list');
  const applyView = (mode) => {
    grid.classList.toggle('view-list', mode === 'list'); // the list: variants of server-card.hbs
    btnGrid?.setAttribute('aria-pressed', String(mode === 'grid'));
    btnList?.setAttribute('aria-pressed', String(mode === 'list'));
    try {
      localStorage.setItem('msm-dash-view', mode);
    } catch {}
  };
  btnGrid?.addEventListener('click', () => applyView('grid'));
  btnList?.addEventListener('click', () => applyView('list'));
  let saved = 'grid';
  try {
    saved = localStorage.getItem('msm-dash-view') || 'grid';
  } catch {}
  applyView(saved === 'list' ? 'list' : 'grid');

  // ---- Live stats hydration ----
  // First paint fetches directly; after that we piggyback on app.js's shared
  // /api/servers/live poll (msm:servers-live) instead of running our own
  // interval, which used to double the request rate on this page.
  hydrate();
  document.addEventListener('msm:servers-live', (e) => {
    applyLiveData(e.detail);
    applyTotals(e.detail);
  });
  // A power button in a row did its work (app.js): the row says so, and the page stays.
  document.addEventListener('msm:server-changed', async ({ detail: { btn } }) => {
    await hydrate();
    if (btn.hidden && document.activeElement === document.body) focusPower(btn.parentElement);
  });
}

/** Cards on screen slide from where they were; the rest is simply there. */
function glide(before) {
  if (reducedMotion()) return;
  for (const [card, was] of before) {
    const now = card.getBoundingClientRect();
    const seen = [was, now].some((r) => r.height && r.bottom > 0 && r.top < innerHeight);
    if (!seen || (was.top === now.top && was.left === now.left)) continue;
    const from = `translate(${was.left - now.left}px, ${was.top - now.top}px)`;
    card.animate([{ transform: from }, { transform: 'none' }], {
      duration: 200,
      easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)',
    });
  }
}

/** The dashboard's sums over all servers, as buildDashboardOverview adds them up. */
function applyTotals(data) {
  const memory = document.querySelector('[data-total-memory]');
  if (!memory || !data?.ok) return;
  const sum = (key) => Object.values(data.servers || {}).reduce((n, live) => n + (Number(live[key]) || 0), 0);
  memory.textContent = fmtBytes(sum('memUsedMb') * 1024 * 1024);
  document.querySelector('[data-total-cores]').textContent = (sum('cpuPct') / 100).toFixed(1);
}

/** The pressed button went, and the focus must not go with it. */
const focusPower = (box) => [...box.children].find((btn) => !btn.hidden)?.focus({ preventScroll: true });

/** The buttons a server in this state has: see powerOf in src/web/cardOrder.js. */
function applyPower(card, power) {
  const box = card.querySelector('[data-card-power]');
  if (!box || box.dataset.cardPower === power) return;
  box.dataset.cardPower = power;
  const has = { restart: power === 'up', start: power !== 'up', stop: power !== 'down' };
  const buttons = [...box.children];
  const focused = buttons.includes(document.activeElement);
  for (const btn of buttons) btn.hidden = !has[btn.dataset.serverAction];
  box.querySelector('[data-server-action="stop"]')?.toggleAttribute('data-server-asleep', power === 'asleep');
  if (focused && !buttons.some((btn) => !btn.hidden && btn === document.activeElement)) focusPower(box);
}

async function hydrateDocker() {
  const el = document.getElementById('docker-status');
  if (!el) return;
  try {
    const res = await fetch('/api/docker/status');
    const data = await res.json();
    const d = data.docker || {};
    if (d.available) {
      el.className = 'mt-1 flex items-center gap-2 text-sm font-semibold text-ok';
      el.innerHTML = '<span class="status-dot relative bg-grass-500"></span> ';
      el.append(`Connected${d.version ? ` · v${d.version}` : ''}`);
    } else {
      el.className = 'mt-1 flex items-center gap-2 text-sm font-semibold text-danger';
      el.innerHTML = '<span class="status-dot relative bg-redstone-500"></span> ';
      el.append('Unreachable');
      // The notice says what to do; Docker's own error code only helps someone who looks for it.
      const warn = document.getElementById('docker-warning');
      if (warn) {
        warn.classList.remove('hidden');
        warn.classList.add('flex');
        if (d.error) warn.title = d.error;
      }
    }
  } catch {
    // No eternal "Checking…" - say we don't know, and retry shortly.
    el.className = 'mt-1 flex items-center gap-2 text-sm font-semibold text-ink-faint';
    el.innerHTML = '<span class="status-dot relative bg-stone-500"></span> ';
    el.append('Unknown, retrying…');
    setTimeout(hydrateDocker, 8000);
  }
}

// Client-side mirror of the server's STATUS_META (src/web/app.js) so live
// hydration can move the dot when a server crashes/stops between reloads.
const STATUS_META = {
  running: { label: 'Running', dot: 'bg-grass-500', text: 'text-ok', pulse: false },
  starting: { label: 'Starting', dot: 'bg-gold-500', text: 'text-warn', pulse: true },
  stalled: { label: 'Stalled', dot: 'bg-redstone-500', text: 'text-danger', pulse: false },
  unhealthy: { label: 'Unhealthy', dot: 'bg-gold-500', text: 'text-warn', pulse: false },
  updating: { label: 'Updating', dot: 'bg-diamond-500', text: 'text-link', pulse: false },
  stopped: { label: 'Stopped', dot: 'bg-stone-500', text: 'text-ink-faint', pulse: false },
  sleeping: { label: 'Sleeping', dot: 'bg-diamond-500', text: 'text-link', pulse: false },
  crashed: { label: 'Crashed', dot: 'bg-redstone-500', text: 'text-danger', pulse: false },
  'over-quota': { label: 'Over Quota', dot: 'bg-redstone-500', text: 'text-danger', pulse: false },
};

function applyStatus(card, status) {
  const meta = STATUS_META[status];
  if (!meta) return;
  const dot = card.querySelector('.status-dot');
  const wrap = dot?.parentElement;
  if (!dot || !wrap) return;
  if (wrap.dataset.status === status) return;
  card.querySelector('[data-wake-note]')?.classList.toggle('hidden', status !== 'sleeping');
  wrap.dataset.status = status;
  wrap.className = `flex items-center gap-1.5 text-xs font-medium ${meta.text}`;
  dot.className = `status-dot relative ${meta.dot} ${meta.pulse ? 'pulse' : ''}`;
  // The label is the text node after the dot.
  for (const node of wrap.childNodes) {
    if (node.nodeType === Node.TEXT_NODE && node.nodeValue.trim()) {
      node.nodeValue = ` ${meta.label}`;
      break;
    }
  }
}

async function hydrate() {
  let data;
  try {
    const res = await fetch('/api/servers/live');
    data = await res.json();
  } catch {
    return;
  }
  applyLiveData(data);
}

function applyLiveData(data) {
  if (!data || !data.ok) return;
  for (const [id, live] of Object.entries(data.servers || {})) {
    const card = grid.querySelector(`[data-server-card="${id}"]`);
    if (!card) continue;
    if (live.status) applyStatus(card, live.status);
    if (live.power) applyPower(card, live.power);
    if (live.at && placeOf.has(card)) Object.assign(placeOf.get(card), live.at);
    const cells = card.querySelectorAll('[data-card-stats] > div');
    if (cells.length !== 3) continue;
    const [playersCell, cpuCell, memCell] = [...cells].map((c) => c.children[1]);

    // A stopped/crashed server must not keep showing its last-known load.
    if (live.status && !['running', 'unhealthy'].includes(live.status)) {
      if (cpuCell) cpuCell.textContent = '-';
      if (memCell && !memCell.querySelector('span')) memCell.textContent = '-';
    }
    if (live.players && playersCell) {
      setLeadingText(playersCell, String(live.players.online));
      const maxSpan = playersCell.querySelector('span');
      if (maxSpan) maxSpan.textContent = `/${live.players.max}`;
      if (live.players.names && live.players.names.length) {
        playersCell.title = live.players.names.join(', ');
      }
    }
    if (cpuCell && live.cpuPct != null) cpuCell.textContent = `${live.cpuPct}%`;
    if (memCell && live.memUsedMb != null) {
      if (memCell.querySelector('span')) setLeadingText(memCell, String(live.memUsedMb));
      else memCell.textContent = `${live.memUsedMb} MB`;
    }
    if (live.startedAt) {
      const status = card.querySelector('.status-dot')?.parentElement;
      if (status) status.title = `Up ${fmtUptime(Date.now() - Date.parse(live.startedAt))}`;
    }
  }
}

function setLeadingText(el, text) {
  if (el.firstChild && el.firstChild.nodeType === Node.TEXT_NODE) {
    el.firstChild.nodeValue = text;
  } else {
    el.prepend(document.createTextNode(text));
  }
}

function fmtUptime(ms) {
  const mins = Math.floor(ms / 60000);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return `${hours}h ${mins % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}
