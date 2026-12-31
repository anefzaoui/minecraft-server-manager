// Global analytics page (/analytics): Overview, Servers and Players tabs over
// /api/analytics. View state lives in the query string so every view (filters,
// tab, sort, an open server or player) can be linked and survives back/forward.
// Chart.js is loaded globally from /vendor/chart.umd.js by the view.
// (The per-server Analytics tab lives in analytics.js; the two share nothing.)
import { toast } from '../lib/toast.js';
import { friendlyError } from '../lib/errors.js';
import { confirmDialog } from '../lib/confirm.js';
import { withBusy } from '../lib/loading.js';
import { escapeHtml as esc } from '../lib/format.js';
import { timeAgo, formatDate, formatDateTime } from '../lib/datetime.js';
import { renderPlayerHead } from '../lib/playerHead.js';

const RANGES = ['24h', '7d', '30d', '90d', 'all'];
const TABS = ['overview', 'servers', 'players'];
const SERVER_SORTS = ['playtime', 'players', 'peak', 'lastActive', 'name'];
const PLAYER_SORTS = ['playtime', 'lastSeen', 'name', 'serverCount'];
const PAGE_SIZE = 50;
const DAY_MS = 86_400_000;

/** 'YYYY-MM-DD' as the panel writes dates. */
const dayName = (day) => formatDate(`${day}T00:00:00Z`, { timeZone: 'UTC' });

/** The same days with the ones nobody played in between, so the bars keep their distance. */
function withEmptyDays(daily, empty) {
  const out = [];
  for (const d of daily) {
    const t = Date.parse(d.day);
    while (out.length && Date.parse(out[out.length - 1].day) + DAY_MS < t) {
      const next = new Date(Date.parse(out[out.length - 1].day) + DAY_MS).toISOString().slice(0, 10);
      out.push({ day: next, ...empty });
    }
    out.push(d);
  }
  return out;
}

function fmtDuration(seconds) {
  const s = Math.max(0, Math.round(seconds || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m`;
  return `${s}s`;
}

const num = (n) => Number(n || 0).toLocaleString(panelLocale());

// Times always pair a relative and an exact form: the visible one is relative
// with the exact time on hover (relTime), or exact with the relative on hover (absTime).
const timeTag = (iso, text, title) => `<time datetime="${esc(iso)}" title="${esc(title)}">${esc(text)}</time>`;
const relTime = (iso) => (iso ? timeTag(iso, timeAgo(iso), formatDateTime(iso)) : 'Never');
const absTime = (iso) => (iso ? timeTag(iso, formatDateTime(iso), timeAgo(iso)) : 'Never');
const seenTime = (iso, online) => (online ? 'Online now' : relTime(iso));

// ---- Activity heatmap (weekday x hour), shared by Overview, server and player views ----
const HEAT_LEVELS = ['bg-ok/10', 'bg-ok/25', 'bg-ok/40', 'bg-ok/60', 'bg-ok/90'];
const panelLocale = () => (window.MSM && window.MSM.locale) || undefined;
const weekdayName = (d, style = 'long') =>
  new Intl.DateTimeFormat(panelLocale(), { weekday: style, timeZone: 'UTC' }).format(
    new Date(Date.UTC(2000, 0, 3 + d))
  );
const hourName = (h) =>
  new Intl.DateTimeFormat(panelLocale(), { hour: 'numeric', timeZone: 'UTC' }).format(
    new Date(Date.UTC(2000, 0, 1, h))
  );
const trimNum = (v) => String(Number(v.toFixed(v < 1 ? 2 : 1)));

function heatTip(d, h, v, mode) {
  const when = `${weekdayName(d)} ${hourName(h)}`;
  if (mode === 'player') return `Online ${Math.round(v * 100)}% of ${weekdayName(d)}s at ${hourName(h)}.`;
  return `${when}: ${trimNum(v)} ${v === 1 ? 'player' : 'players'} online on average.`;
}

/** Fill `container` with a 7x24 grid from a /hours payload. mode: 'server' | 'player'. */
function renderHeatmap(container, data, { mode = 'server' } = {}) {
  if (!container) return;
  if (!data) {
    container.innerHTML = failedText('Could not load the activity.');
    return;
  }
  if (!data.peakCell) {
    container.innerHTML = '<p class="py-4 text-center text-sm text-ink-faint">No activity in this range.</p>';
    return;
  }
  const max = data.max || 1;
  const p = data.peakCell;
  // What the colors show, in words: the busiest hour of each day.
  const spoken = data.cells
    .map((row, d) => {
      const top = Math.max(...row);
      return top > 0 ? heatTip(d, row.indexOf(top), top, mode) : `${weekdayName(d)}: nobody.`;
    })
    .join(' ');
  let html = `<div class="grid grid-cols-[2.25rem_repeat(24,minmax(0,1fr))] gap-px sm:gap-0.5" role="img" aria-label="${esc(`Activity by weekday and hour. The busiest hour of each day. ${spoken}`)}">`;
  html += '<span></span>';
  for (let h = 0; h < 24; h += 6)
    html += `<span class="col-span-6 text-[10px] text-ink-faint">${esc(hourName(h))}</span>`;
  for (let d = 0; d < 7; d++) {
    html += `<span class="pr-1 text-right text-[10px] leading-5 text-ink-faint">${esc(weekdayName(d, 'short'))}</span>`;
    for (let h = 0; h < 24; h++) {
      const v = data.cells[d][h];
      const cls =
        v > 0
          ? HEAT_LEVELS[Math.min(HEAT_LEVELS.length - 1, Math.ceil((v / max) * HEAT_LEVELS.length) - 1)]
          : 'bg-inset';
      html += `<div class="h-5 rounded-sm ${cls}" data-tip="${esc(heatTip(d, h, v, mode))}"></div>`;
    }
  }
  html += '</div>';
  html += `<p class="mt-2 text-sm text-ink-soft" data-heat-line>Busiest: ${esc(weekdayName(p.day))}s around ${esc(hourName(p.hour))}.</p>`;
  container.innerHTML = html;
  // A finger has no hover: a tapped hour is written out below the grid.
  container.onclick = (e) => {
    const cell = e.target.closest('[data-tip]');
    if (cell) container.querySelector('[data-heat-line]').textContent = cell.dataset.tip;
  };
}

const failedText = (text) => `<p class="py-4 text-center text-sm text-ink-faint">${esc(text)}</p>`;

const heatCard = (id, title) => `<div class="card">
  <div class="border-b border-line p-3"><h3 class="font-semibold">${esc(title)}</h3></div>
  <div class="p-3" id="${id}"><p class="py-4 text-center text-sm text-ink-faint">Loading…</p></div>
  <p class="help max-w-none border-t border-line p-3">Averaged over the selected range, in the panel's time zone.</p>
</div>`;

function init(el) {
  const $ = (id) => document.getElementById(id);
  const isAdmin = el.dataset.admin === '1';
  const opts = [...el.querySelectorAll('[data-server-opt]')];
  const state = {
    servers: null, // null = every visible server
    deleted: false,
    range: '30d',
    tab: 'overview',
    ssort: 'playtime',
    psort: 'playtime',
    q: '',
    server: '',
    player: '',
  };

  // ---- Theme-aware chart colors (canvas can't follow CSS variables) ----
  function themeColors() {
    const css = getComputedStyle(document.documentElement);
    const v = (name, fb) => css.getPropertyValue(name).trim() || fb;
    const line = css.getPropertyValue('--color-line').trim();
    return {
      palette: [
        v('--color-grass-400', '#59c53e'),
        v('--color-diamond-400', '#3cc5c7'),
        v('--color-gold-400', '#f0b42f'),
        v('--color-redstone-400', '#f87171'),
        v('--color-stone-400', '#87919b'),
      ],
      grid: line ? `${line}66` : 'rgba(128,128,128,.12)',
      tick: v('--color-ink-faint', '#87919b'),
    };
  }
  let colors = themeColors();
  const charts = {}; // canvas id -> Chart
  // More servers than colors: the next round is paler (bars) or dashed (lines).
  const barColor = (i) => colors.palette[i % 5] + ['', '99', '55'][Math.floor(i / 5) % 3];
  const lineDash = (i) => [[], [6, 3], [2, 3]][Math.floor(i / 5) % 3];

  function dropChart(id) {
    charts[id]?.destroy();
    delete charts[id];
  }

  function drawChart(id, config) {
    dropChart(id);
    const canvas = $(id);
    if (!canvas || !window.Chart) return;
    canvas.setAttribute('aria-label', config.label);
    const stacked = !!config.stacked;
    charts[id] = new window.Chart(canvas, {
      type: config.type,
      data: config.data,
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: matchMedia('(prefers-reduced-motion: reduce)').matches ? false : { duration: 200 },
        interaction: { mode: 'index', intersect: false },
        scales: {
          x: {
            stacked,
            grid: { display: false },
            ticks: {
              color: colors.tick,
              maxTicksLimit: canvas.clientWidth < 500 ? 4 : 8,
              maxRotation: 0,
              ...(config.xTick ? { callback: config.xTick } : {}),
            },
          },
          y: {
            stacked,
            beginAtZero: true,
            grid: { color: colors.grid },
            ticks: { color: colors.tick, precision: 0, callback: config.yTick, stepSize: config.yStep },
          },
        },
        plugins: {
          legend: { display: config.legend, labels: { color: colors.tick, boxWidth: 12 } },
          tooltip: { callbacks: config.tooltip || {} },
        },
      },
    });
  }

  new MutationObserver(() => {
    colors = themeColors();
    for (const ch of Object.values(charts)) {
      ch.options.scales.x.ticks.color = colors.tick;
      ch.options.scales.y.ticks.color = colors.tick;
      ch.options.scales.y.grid.color = colors.grid;
      if (ch.options.plugins.legend.labels) ch.options.plugins.legend.labels.color = colors.tick;
      ch.update('none');
    }
  }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

  // ---- State <-> query string ----
  function readUrl() {
    const p = new URLSearchParams(location.search);
    state.deleted = p.get('deleted') === '1';
    state.range = RANGES.includes(p.get('range')) ? p.get('range') : '30d';
    state.tab = TABS.includes(p.get('tab')) ? p.get('tab') : 'overview';
    state.ssort = SERVER_SORTS.includes(p.get('ssort')) ? p.get('ssort') : 'playtime';
    state.psort = PLAYER_SORTS.includes(p.get('psort')) ? p.get('psort') : 'playtime';
    state.q = (p.get('q') || '').slice(0, 64);
    state.server = p.get('server') || '';
    state.player = p.get('player') || '';
    // A detail link implies its tab.
    if (state.server) state.tab = 'servers';
    else if (state.player) state.tab = 'players';
    const wanted = p.get('servers');
    const set = wanted ? new Set(wanted.split(',').filter(Boolean)) : null;
    for (const o of opts) {
      const box = o.querySelector('input');
      box.checked = set ? set.has(box.value) : true;
    }
    if (set && !opts.some((o) => o.querySelector('input').checked)) {
      for (const o of opts) o.querySelector('input').checked = true; // unknown ids: fall back to all
    }
  }

  function urlOf(state) {
    const p = new URLSearchParams();
    if (state.servers) p.set('servers', state.servers.join(','));
    if (state.deleted) p.set('deleted', '1');
    if (state.range !== '30d') p.set('range', state.range);
    if (state.tab !== 'overview') p.set('tab', state.tab);
    if (state.ssort !== 'playtime') p.set('ssort', state.ssort);
    if (state.psort !== 'playtime') p.set('psort', state.psort);
    if (state.q) p.set('q', state.q);
    if (state.server) p.set('server', state.server);
    if (state.player) p.set('player', state.player);
    const qs = p.toString();
    return location.pathname + (qs ? `?${qs}` : '');
  }
  const playerUrl = (key) => urlOf({ ...state, tab: 'players', server: '', player: key });

  function writeUrl(push) {
    const url = urlOf(state);
    if (url === location.pathname + location.search) return;
    history[push ? 'pushState' : 'replaceState'](null, '', url);
  }

  // ---- Server picker ----
  function visibleBoxes() {
    return opts.filter((o) => !o.hidden).map((o) => o.querySelector('input'));
  }

  function syncSelection() {
    const boxes = visibleBoxes();
    const on = boxes.filter((b) => b.checked);
    state.servers = on.length === boxes.length ? null : on.map((b) => b.value);
    $('ag-servers-text').textContent =
      on.length === boxes.length
        ? 'All Servers'
        : on.length === 1
          ? opts.find((o) => o.querySelector('input') === on[0]).querySelector('span').textContent
          : `${on.length} of ${boxes.length} Servers`;
  }

  function applyDeletedVisibility() {
    for (const o of opts) {
      if (o.dataset.deleted === '1') o.hidden = !state.deleted;
    }
    $('ag-deleted').checked = state.deleted;
  }

  function syncControls() {
    applyDeletedVisibility();
    syncSelection();
    for (const c of el.querySelectorAll('#ag-ranges [data-range]')) {
      c.setAttribute('aria-pressed', String(c.dataset.range === state.range));
    }
    for (const t of el.querySelectorAll('[data-tab]')) {
      const on = t.dataset.tab === state.tab;
      t.setAttribute('aria-selected', String(on));
      t.tabIndex = on ? 0 : -1;
      t.classList.toggle('border-grass-500', on);
      t.classList.toggle('text-ink', on);
      t.classList.toggle('border-transparent', !on);
      t.classList.toggle('text-ink-faint', !on);
    }
    for (const p of el.querySelectorAll('[data-panel]')) p.hidden = p.dataset.panel !== state.tab;
    $('ag-q').value = state.q;
    $('ag-ssort').value = state.ssort;
    $('ag-psort').value = state.psort;
    for (const [table, sort] of [
      ['ag-servers-body', state.ssort],
      ['ag-players-body', state.psort],
    ]) {
      for (const b of $(table).closest('table').querySelectorAll('[data-sort]')) {
        const on = b.dataset.sort === sort;
        const up = sort === 'name';
        b.classList.toggle('text-ok', on);
        const th = b.closest('th');
        if (on) th.setAttribute('aria-sort', up ? 'ascending' : 'descending');
        else th.removeAttribute('aria-sort');
        b.innerHTML = esc(th.dataset.th) + (on ? ` <span aria-hidden="true">${up ? '↑' : '↓'}</span>` : '');
      }
    }
  }

  // ---- API ----
  function baseParams() {
    const p = new URLSearchParams();
    if (state.servers) p.set('servers', state.servers.join(','));
    if (state.deleted) p.set('deleted', '1');
    p.set('range', state.range);
    return p;
  }

  async function api(path, extra = {}) {
    const p = baseParams();
    for (const [k, v] of Object.entries(extra)) if (v !== '' && v != null) p.set(k, v);
    try {
      const res = await fetch(`/api/analytics${path}?${p}`, { headers: { Accept: 'application/json' } });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        toast(friendlyError(res, { action: 'load analytics' }), { kind: 'error' });
        return null;
      }
      return data;
    } catch (err) {
      toast(friendlyError(err, { action: 'load analytics' }), { kind: 'error' });
      return null;
    }
  }

  const tokens = {}; // per-section request token: a stale response never paints over a newer one
  const fresh = (name) => (tokens[name] = (tokens[name] || 0) + 1);
  const stale = (name, t) => tokens[name] !== t;

  const emptyRow = (cols, text) =>
    `<tr><td colspan="${cols}" class="p-6 text-center text-ink-faint">${esc(text)}</td></tr>`;
  const noneSelected = () => visibleBoxes().every((b) => !b.checked);

  // ---- Overview ----
  async function loadOverview() {
    const t = fresh('overview');
    if (noneSelected()) return emptyOverview('Select at least one server.');
    const data = await api('/overview', { split: $('ag-split').checked ? '1' : '' });
    if (stale('overview', t)) return;
    if (!data) return emptyOverview('Could not load the analytics.');
    renderTiles(data.summary);
    renderOnline(data.online);
    renderBars(data.servers);
    renderTop(data.topPlayers);
    renderHeatmap($('ag-heat'), data.hours, { mode: 'server' });
  }

  function emptyOverview(text) {
    for (const id of ['play', 'players', 'peak', 'sessions', 'busiest']) $(`ag-t-${id}`).textContent = '-';
    for (const id of ['peak-at', 'busiest-play']) $(`ag-t-${id}`).textContent = '';
    dropChart('ag-online-chart');
    $('ag-online-chart').parentElement.classList.add('hidden');
    $('ag-online-empty').classList.remove('hidden');
    $('ag-online-empty').textContent = text;
    $('ag-heat').innerHTML = failedText(text);
    $('ag-bars').innerHTML = failedText(text);
    $('ag-top').innerHTML = `<li class="p-3">${failedText(text)}</li>`;
  }

  function renderTiles(s) {
    $('ag-t-play').textContent = fmtDuration(s.playSeconds);
    $('ag-t-players').textContent = num(s.uniquePlayers);
    $('ag-t-peak').textContent = num(s.peakOnline);
    $('ag-t-peak-at').innerHTML = s.peakOnline && s.peakAt ? absTime(s.peakAt) : '';
    $('ag-t-sessions').textContent = num(s.sessions);
    const b = s.busiestServer;
    $('ag-t-busiest').textContent = b ? b.name : 'None yet';
    $('ag-t-busiest-play').textContent = b ? fmtDuration(b.playSeconds) : '';
  }

  function renderOnline(data) {
    const empty = !data.series.some((s) => s.values.some((v) => v > 0));
    $('ag-online-empty').classList.toggle('hidden', !empty);
    $('ag-online-empty').textContent = 'No players were online in this range.';
    $('ag-online-chart').parentElement.classList.toggle('hidden', empty);
    if (empty) {
      dropChart('ag-online-chart');
      return;
    }
    const daily = data.bucketMs >= 86_400_000;
    const labels = data.buckets.map((b) =>
      daily ? formatDateTime(b, { timeStyle: undefined }) : formatDateTime(b, { dateStyle: 'short' })
    );
    // The axis names the days (or the hours of one day); the tooltip has both.
    const tick = data.bucketMs < 3_600_000 ? { timeStyle: 'short' } : { month: 'short', day: 'numeric' };
    const split = data.series.length > 1 || data.series[0]?.serverId;
    const peak = Math.max(...data.series.flatMap((s) => Math.max(...s.values)));
    // Not stacked: these are each server's highest numbers, and they needn't have
    // been reached at the same moment, so their sum means nothing.
    drawChart('ag-online-chart', {
      type: 'line',
      legend: !!split,
      xTick: (i) => formatDateTime(data.buckets[i], { dateStyle: undefined, timeStyle: undefined, ...tick }),
      label: split
        ? `Players online over time. The most on each server: ${data.series.map((s) => `${s.name} ${num(Math.max(...s.values))}`).join(', ')}.`
        : `Players online over time, from ${labels[0]} to ${labels[labels.length - 1]}. The most at once: ${num(peak)}.`,
      data: {
        labels,
        datasets: data.series.map((s, i) => {
          const c = colors.palette[i % colors.palette.length];
          return {
            label: s.name,
            data: s.values,
            borderColor: c,
            backgroundColor: split ? c : `${c}33`,
            borderDash: lineDash(i),
            fill: !split,
            tension: 0.25,
            pointRadius: 0,
            borderWidth: 2,
          };
        }),
      },
    });
  }

  function renderBars(list) {
    const box = $('ag-bars');
    const rows = list.filter((s) => s.playSeconds > 0);
    if (!rows.length) {
      box.innerHTML = '<p class="py-4 text-center text-sm text-ink-faint">No play time recorded in this range.</p>';
      return;
    }
    const max = Math.max(...rows.map((s) => s.playSeconds));
    box.innerHTML = rows
      .map(
        (s) => `<div class="mb-3 last:mb-0">
          <div class="mb-1 flex items-baseline justify-between gap-2 text-sm">
            <span class="min-w-0 truncate">${esc(s.name)}${s.deleted ? ' <span class="badge">Deleted</span>' : ''}</span>
            <span class="shrink-0 tabular-nums text-ink-faint">${esc(fmtDuration(s.playSeconds))}</span>
          </div>
          <div class="h-2 rounded-sm bg-inset"><div class="h-full rounded-sm bg-ok" style="width:${Math.max(2, Math.round((s.playSeconds / max) * 100))}%"></div></div>
        </div>`
      )
      .join('');
  }

  function playerCell(p, serverId) {
    const uuid = p.uuid || '';
    return `<span class="flex min-w-0 items-center gap-2">
      <img class="size-6 shrink-0 rounded-sm bg-inset" alt="" ${uuid ? `data-head-uuid="${esc(uuid)}" data-head-server="${esc(serverId || '')}"` : ''} src="data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==">
      <span class="min-w-0 truncate">${esc(p.name)}</span></span>`;
  }

  function paintHeads(scope) {
    for (const img of scope.querySelectorAll('img[data-head-uuid]')) {
      if (img.dataset.headServer) renderPlayerHead(img, img.dataset.headUuid, { serverId: img.dataset.headServer });
    }
  }

  function renderTop(rows) {
    const ol = $('ag-top');
    if (!rows.length) {
      ol.innerHTML = '<li class="p-6 text-center text-sm text-ink-faint">No play time recorded in this range.</li>';
      return;
    }
    ol.innerHTML = rows
      .map((p, i) => {
        const live = (p.servers || []).find((s) => !s.deleted);
        return `<li><a class="flex items-center gap-3 p-3 text-sm hover:bg-inset" href="${esc(playerUrl(p.key))}" data-open-player="${esc(p.key)}">
          <span class="w-5 shrink-0 text-right tabular-nums text-ink-faint">${i + 1}</span>
          ${playerCell(p, live && live.id)}
          <span class="ml-auto shrink-0 tabular-nums text-ink-faint">${esc(fmtDuration(p.playSeconds))}</span></a></li>`;
      })
      .join('');
    paintHeads(ol);
  }

  /** Seconds between two lines of a play time chart: full hours (or quarters), at most about six lines. */
  const hourStep = (max) =>
    [900, 1800, 3600, 7200, 10_800, 21_600, 43_200].find((s) => max / s <= 6) || Math.ceil(max / 6 / 86_400) * 86_400;

  /** A play time chart in words, for whoever can't see it. rows: [day, seconds] */
  function dailyLabel(rows) {
    const top = rows.reduce((a, b) => (b[1] > a[1] ? b : a));
    const total = rows.reduce((n, r) => n + r[1], 0);
    return `Play time per day. ${fmtDuration(total)} from ${dayName(rows[0][0])} to ${dayName(rows[rows.length - 1][0])}, the most on ${dayName(top[0])} with ${fmtDuration(top[1])}.`;
  }

  // ---- Servers tab ----
  async function loadServers() {
    if (state.server) return loadServerDetail();
    showDetail('server', false);
    const t = fresh('servers');
    const body = $('ag-servers-body');
    if (noneSelected()) {
      body.innerHTML = emptyRow(5, 'Select at least one server.');
      return;
    }
    body.innerHTML = emptyRow(5, 'Loading…');
    const data = await api('/servers', { sort: state.ssort });
    if (stale('servers', t)) return;
    if (!data) {
      body.innerHTML = emptyRow(5, 'Could not load servers.');
      return;
    }
    if (!data.servers.length) {
      body.innerHTML = emptyRow(5, 'No servers match these filters.');
      return;
    }
    body.innerHTML = data.servers
      .map(
        (s) => `<tr>
        <td data-th="Server"><button type="button" class="flex items-center gap-2 text-left font-medium hover:underline" data-open-server="${esc(s.id)}">
          <span class="truncate">${esc(s.name)}</span>${s.deleted ? '<span class="badge">Deleted</span>' : ''}</button></td>
        <td class="text-right tabular-nums" data-th="Players">${num(s.players)}</td>
        <td class="text-right tabular-nums" data-th="Play Time">${esc(fmtDuration(s.playSeconds))}</td>
        <td class="text-right tabular-nums" data-th="Peak Online">${num(s.peakOnline)}</td>
        <td class="text-right" data-th="Last Active">${seenTime(s.lastActive, s.online)}</td></tr>`
      )
      .join('');
  }

  function showDetail(which, on) {
    const [list, detail] =
      which === 'server' ? ['ag-servers-list', 'ag-server-detail'] : ['ag-players-list', 'ag-player-detail'];
    $(list).hidden = on;
    $(detail).hidden = !on;
    if (!on) {
      const canvases = which === 'server' ? ['ag-s-daily'] : ['ag-p-daily'];
      for (const id of canvases) dropChart(id);
    }
  }

  // The list with the pressed button is gone now; go on from the top of what opened.
  const focusBack = (kind) => el.querySelector(`[data-back="${kind}"]`)?.focus();

  const backLink = (kind, label) =>
    `<button type="button" class="btn btn-ghost btn-sm" data-back="${kind}">${label}</button>`;

  async function loadServerDetail() {
    showDetail('server', true);
    const box = $('ag-server-detail');
    const t = fresh('server-detail');
    box.innerHTML = `<div>${backLink('server', 'Back to Servers')}</div><div class="space-y-4" data-body><p class="p-6 text-center text-sm text-ink-faint">Loading…</p></div>`;
    const main = box.querySelector('[data-body]');
    const data = await api(`/servers/${encodeURIComponent(state.server)}`);
    if (stale('server-detail', t)) return;
    if (!data) {
      main.innerHTML = `<div class="notice notice-warn">That server's stats could not be loaded.</div>`;
      return;
    }
    const s = data.server;
    const live = s.deleted ? '' : s.id;
    main.innerHTML = `
      <div class="card flex flex-wrap items-center gap-3 p-3">
        <h3 class="min-w-0 truncate text-lg font-semibold">${esc(s.name)}</h3>
        ${s.deleted ? '<span class="badge">Deleted</span>' : ''}
        ${s.deleted && s.deletedAt ? `<span class="text-xs text-ink-faint">Deleted ${relTime(s.deletedAt)}.</span>` : ''}
        ${s.deleted && isAdmin ? '<button type="button" class="btn btn-danger btn-sm ml-auto" id="ag-remove-stats">Remove Stats</button>' : ''}
      </div>
      <div class="grid items-start gap-4 lg:grid-cols-2">
        <div class="card">
          <div class="border-b border-line p-3"><h3 class="font-semibold">Players</h3></div>
          <ol class="divide-y divide-line" id="ag-s-players"></ol>
        </div>
        <div class="card">
          <div class="border-b border-line p-3"><h3 class="font-semibold">Play Time per Day</h3></div>
          <div class="relative h-64 p-3"><canvas id="ag-s-daily" role="img" aria-label="Play time per day"></canvas></div>
          <p class="hidden p-6 text-center text-sm text-ink-faint" id="ag-s-daily-empty">No play time recorded in this range.</p>
        </div>
      </div>
      ${heatCard('ag-s-heat', 'When Players Are Online')}`;
    api('/hours', { servers: s.id, deleted: '1' }).then((h) => {
      if (!stale('server-detail', t)) renderHeatmap($('ag-s-heat'), h, { mode: 'server' });
    });
    const ol = $('ag-s-players');
    ol.innerHTML = data.players.length
      ? data.players
          .map(
            (
              p
            ) => `<li><a class="flex items-center gap-3 p-3 text-sm hover:bg-inset" href="${esc(playerUrl(p.key))}" data-open-player="${esc(p.key)}">
              ${playerCell(p, live)}
              <span class="ml-auto shrink-0 text-right tabular-nums text-ink-faint">${esc(fmtDuration(p.playSeconds))}<span class="block text-xs">${seenTime(p.lastSeen, p.online)}</span></span></a></li>`
          )
          .join('')
      : '<li class="p-6 text-center text-sm text-ink-faint">No play time recorded in this range.</li>';
    paintHeads(ol);

    const daily = withEmptyDays(data.daily, { playSeconds: 0 });
    const hasDaily = daily.some((d) => d.playSeconds > 0);
    $('ag-s-daily-empty').classList.toggle('hidden', hasDaily);
    $('ag-s-daily').parentElement.classList.toggle('hidden', !hasDaily);
    if (hasDaily) {
      drawChart('ag-s-daily', {
        type: 'bar',
        legend: false,
        label: dailyLabel(daily.map((d) => [d.day, d.playSeconds])),
        yTick: (v) => (v ? fmtDuration(v).replace(' 0m', '') : '0'),
        yStep: hourStep(Math.max(...daily.map((d) => d.playSeconds))),
        tooltip: { label: (c) => fmtDuration(c.parsed.y) },
        data: {
          labels: daily.map((d) => dayName(d.day)),
          datasets: [{ label: 'Play Time', data: daily.map((d) => d.playSeconds), backgroundColor: colors.palette[0] }],
        },
      });
    }
    $('ag-remove-stats')?.addEventListener('click', (e) => removeStats(s, e.currentTarget));
  }

  async function removeStats(s, btn) {
    const ok = await confirmDialog({
      title: 'Remove these stats?',
      message: `This permanently removes the recorded play time for ${s.name}.`,
      detail: 'The server is already deleted, so this cannot be undone.',
      confirmLabel: 'Remove Stats',
      danger: true,
    });
    if (!ok) return;
    await withBusy(btn, 'Removing…', async () => {
      try {
        const res = await fetch(`/api/analytics/deleted-servers/${encodeURIComponent(s.id)}`, { method: 'DELETE' });
        if (!res.ok) {
          toast(friendlyError(res, { action: 'remove these stats' }), { kind: 'error' });
          return;
        }
        toast('Stats removed.');
        const box = opts.find((o) => o.querySelector('input').value === s.id);
        if (box) {
          box.remove();
          opts.splice(opts.indexOf(box), 1);
        }
        state.server = '';
        syncSelection();
        writeUrl(false);
        refresh();
      } catch (err) {
        toast(friendlyError(err, { action: 'remove these stats' }), { kind: 'error' });
      }
    });
  }

  // ---- Players tab ----
  let playerRows = [];
  let nextCursor = null;

  async function loadPlayers({ more = false } = {}) {
    if (state.player) return loadPlayerDetail();
    showDetail('player', false);
    const t = fresh('players');
    const body = $('ag-players-body');
    if (noneSelected()) {
      body.innerHTML = emptyRow(4, 'Select at least one server.');
      $('ag-more').hidden = true;
      return;
    }
    if (!more) {
      playerRows = [];
      body.innerHTML = emptyRow(4, 'Loading…');
    }
    const data = await api('/players', {
      sort: state.psort,
      q: state.q,
      limit: PAGE_SIZE,
      cursor: more ? nextCursor : '',
    });
    if (stale('players', t)) return;
    if (!data) {
      if (!more) body.innerHTML = emptyRow(4, 'Could not load players.');
      return;
    }
    playerRows = playerRows.concat(data.rows);
    nextCursor = data.nextCursor;
    $('ag-more').hidden = nextCursor == null;
    if (!playerRows.length) {
      body.innerHTML = emptyRow(4, state.q ? 'No players match that search.' : 'No players recorded in this range.');
      return;
    }
    body.innerHTML = playerRows
      .map((p) => {
        const live = (p.servers || []).find((s) => !s.deleted);
        const chips = (p.servers || [])
          .map(
            (s) =>
              `<span class="chip max-w-40"><span class="truncate">${esc(s.name)}</span>${s.deleted ? '<span class="badge">Deleted</span>' : ''}</span>`
          )
          .join('');
        return `<tr>
          <td data-th="Player"><button type="button" class="text-left font-medium hover:underline" data-open-player="${esc(p.key)}">${playerCell(p, live && live.id)}</button></td>
          <td class="text-right tabular-nums" data-th="Play Time">${esc(fmtDuration(p.playSeconds))}</td>
          <td data-th="Servers"><span class="flex flex-wrap gap-1">${chips}</span></td>
          <td class="text-right" data-th="Last Seen">${seenTime(p.lastSeen, p.online)}</td></tr>`;
      })
      .join('');
    paintHeads(body);
  }

  async function loadPlayerDetail() {
    showDetail('player', true);
    const box = $('ag-player-detail');
    const t = fresh('player-detail');
    box.innerHTML = `<div>${backLink('player', 'Back to Players')}</div><div class="space-y-4" data-body><p class="p-6 text-center text-sm text-ink-faint">Loading…</p></div>`;
    const main = box.querySelector('[data-body]');
    const data = await api(`/players/${encodeURIComponent(state.player)}`);
    if (stale('player-detail', t)) return;
    if (!data) {
      main.innerHTML = `<div class="notice notice-warn">That player's stats could not be loaded.</div>`;
      return;
    }
    const p = data.player;
    const live = data.servers.find((s) => !s.deleted);
    main.innerHTML = `
      <div class="card flex items-center gap-3 p-3 text-lg font-semibold">${playerCell(p, live && live.id)}</div>
      <div class="card overflow-x-auto">
        <table class="table-base table-stack">
          <thead><tr><th data-th="Server">Server</th><th class="text-right" data-th="Play Time">Play Time</th><th class="text-right" data-th="Sessions">Sessions</th><th class="text-right" data-th="First Seen">First Seen</th><th class="text-right" data-th="Last Seen">Last Seen</th></tr></thead>
          <tbody>${
            data.servers.length
              ? data.servers
                  .map(
                    (s) => `<tr>
              <td data-th="Server"><span class="flex items-center gap-2"><span class="truncate">${esc(s.name)}</span>${s.deleted ? '<span class="badge">Deleted</span>' : ''}</span></td>
              <td class="text-right tabular-nums" data-th="Play Time">${esc(fmtDuration(s.playSeconds))}</td>
              <td class="text-right tabular-nums" data-th="Sessions">${num(s.sessions)}</td>
              <td class="text-right" data-th="First Seen">${absTime(s.firstSeen)}</td>
              <td class="text-right" data-th="Last Seen">${seenTime(s.lastSeen, s.online)}</td></tr>`
                  )
                  .join('')
              : emptyRow(5, 'No play time recorded in this range.')
          }</tbody>
        </table>
      </div>
      <div class="card">
        <div class="border-b border-line p-3"><h3 class="font-semibold">Play Time per Day</h3></div>
        <div class="relative h-64 p-3"><canvas id="ag-p-daily" role="img" aria-label="Play time per day by server"></canvas></div>
        <p class="hidden p-6 text-center text-sm text-ink-faint" id="ag-p-daily-empty">No play time recorded in this range.</p>
      </div>
      ${heatCard('ag-p-heat', 'Usual Play Times')}
      <div class="card">
        <div class="border-b border-line p-3"><h3 class="font-semibold">Recent Sessions</h3></div>
        <ol class="divide-y divide-line" id="ag-p-sessions"></ol>
      </div>`;

    api('/hours', { player: p.key }).then((h) => {
      if (!stale('player-detail', t)) renderHeatmap($('ag-p-heat'), h, { mode: 'player' });
    });

    const daily = withEmptyDays(data.daily, { byServer: {} });
    const secondsOf = (d) => Object.values(d.byServer).reduce((n, v) => n + v, 0);
    const hasDaily = daily.some((d) => secondsOf(d) > 0);
    $('ag-p-daily-empty').classList.toggle('hidden', hasDaily);
    $('ag-p-daily').parentElement.classList.toggle('hidden', !hasDaily);
    if (hasDaily) {
      drawChart('ag-p-daily', {
        type: 'bar',
        stacked: true,
        legend: data.servers.length > 1,
        label: dailyLabel(daily.map((d) => [d.day, secondsOf(d)])),
        yTick: (v) => (v ? fmtDuration(v).replace(' 0m', '') : '0'),
        yStep: hourStep(Math.max(...daily.map(secondsOf))),
        tooltip: { label: (c) => `${c.dataset.label}: ${fmtDuration(c.parsed.y)}` },
        data: {
          labels: daily.map((d) => dayName(d.day)),
          datasets: data.servers.map((s, i) => ({
            label: s.name,
            data: daily.map((d) => d.byServer[s.id] || 0),
            backgroundColor: barColor(i),
          })),
        },
      });
    }

    $('ag-p-sessions').innerHTML = data.recentSessions.length
      ? data.recentSessions
          .map((s) => {
            const secs = s.endedAt ? (new Date(s.endedAt) - new Date(s.startedAt)) / 1000 : null;
            return `<li class="flex flex-wrap items-center gap-2 p-3 text-sm">
              <span class="min-w-0 flex-1 truncate">${esc(s.serverName)}</span>
              <span class="text-ink-faint">${absTime(s.startedAt)}</span>
              <span class="w-20 shrink-0 text-right tabular-nums">${s.endedAt ? esc(fmtDuration(secs)) : '<span class="badge badge-ok">Online</span>'}</span></li>`;
          })
          .join('')
      : '<li class="p-6 text-center text-sm text-ink-faint">No sessions recorded in this range.</li>';
  }

  // ---- Orchestration ----
  function refresh() {
    if (state.tab === 'overview') return loadOverview();
    if (state.tab === 'servers') return loadServers();
    return loadPlayers();
  }

  function change({ push = false } = {}) {
    syncControls();
    writeUrl(push);
    refresh();
  }

  el.addEventListener('click', (e) => {
    const range = e.target.closest('[data-range]');
    if (range) {
      state.range = range.dataset.range;
      return change();
    }
    const tab = e.target.closest('[data-tab]');
    if (tab) {
      state.tab = tab.dataset.tab;
      state.server = '';
      state.player = '';
      return change({ push: true });
    }
    const sort = e.target.closest('[data-sort]');
    if (sort) {
      state[state.tab === 'servers' ? 'ssort' : 'psort'] = sort.dataset.sort;
      return change();
    }
    const os = e.target.closest('[data-open-server]');
    if (os) {
      e.preventDefault();
      state.server = os.dataset.openServer;
      change({ push: true });
      return focusBack('server');
    }
    const op = e.target.closest('[data-open-player]');
    if (op && !(e.ctrlKey || e.metaKey || e.shiftKey)) {
      e.preventDefault();
      state.tab = 'players';
      state.server = '';
      state.player = op.dataset.openPlayer;
      change({ push: true });
      return focusBack('player');
    }
    const back = e.target.closest('[data-back]');
    if (back) {
      state[back.dataset.back] = '';
      change({ push: true });
      return el.querySelector(`[data-tab="${state.tab}"]`).focus();
    }
    if (e.target.closest('#ag-more')) loadPlayers({ more: true });
  });

  $('ag-tabs').addEventListener('keydown', (e) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const tab = TABS[(TABS.indexOf(state.tab) + step + TABS.length) % TABS.length];
    const button = el.querySelector(`[data-tab="${tab}"]`);
    button.click();
    button.focus();
  });
  for (const [id, key] of [
    ['ag-ssort', 'ssort'],
    ['ag-psort', 'psort'],
  ]) {
    $(id).addEventListener('change', (e) => {
      state[key] = e.target.value;
      change();
    });
  }
  $('ag-deleted').addEventListener('change', (e) => {
    state.deleted = e.target.checked;
    applyDeletedVisibility();
    change();
  });
  $('ag-split').addEventListener('change', () => {
    if (state.tab === 'overview') loadOverview();
  });
  $('ag-servers').addEventListener('change', (e) => {
    if (e.target.matches('input[type="checkbox"]')) change();
  });
  $('ag-servers-all').addEventListener('click', () => {
    for (const b of visibleBoxes()) b.checked = true;
    change();
  });
  $('ag-servers-none').addEventListener('click', () => {
    for (const b of visibleBoxes()) b.checked = false;
    change();
  });
  document.addEventListener('click', (e) => {
    const d = $('ag-servers');
    if (d.open && !d.contains(e.target)) d.open = false;
  });

  $('ag-servers').addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !$('ag-servers').open) return;
    $('ag-servers').open = false;
    $('ag-servers-label').focus();
  });

  let qTimer;
  $('ag-q').addEventListener('input', (e) => {
    clearTimeout(qTimer);
    qTimer = setTimeout(() => {
      state.q = e.target.value.trim();
      writeUrl(false);
      loadPlayers();
    }, 300);
  });

  window.addEventListener('popstate', () => {
    readUrl();
    syncControls();
    refresh();
  });

  readUrl();
  syncControls();
  writeUrl(false);
  refresh();
}

// Start last: init() reads the module-level constants above, which don't exist
// until their declarations run (calling it from the top crashed the page).
const root = document.getElementById('ag-root');
if (root) init(root);
