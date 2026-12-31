// World quick-controls rail (rendered by world-controls.hbs on every server
// tab): time, weather, gamerules, difficulty, plus a live in-game clock. The
// clock ticks locally (20 ticks/s) between RCON resyncs so it stays honest
// even right after a /time set intervention.
import { toast } from '../lib/toast.js';
import { setBusy } from '../lib/loading.js';
import { fieldError } from '../lib/forms.js';
import { request } from '../lib/request.js';

const root = document.querySelector('[data-world-controls]');

// The button that folds the rail to a strip and opens it again (wide screens). This
// browser remembers it for every tab; rail-choice.hbs applies it before the page is drawn.
const fold = document.querySelector('[data-wc-fold]');
const page = fold?.closest('[data-rail]');
if (page) {
  const sync = () => {
    const open = page.dataset.rail === 'open';
    fold.setAttribute('aria-expanded', String(open));
    if (open) fold.dataset.tip = 'Fold these controls away.';
    else delete fold.dataset.tip; // the strip says its name
  };
  sync();
  fold.addEventListener('click', () => {
    page.dataset.rail = page.dataset.rail === 'open' ? 'folded' : 'open';
    sync();
    try {
      localStorage.setItem('msm-world-controls', page.dataset.rail);
    } catch {
      // Not remembered, then: private windows may refuse it.
    }
  });
}

if (root) init(root.dataset.worldControls, root.dataset.running === '1');

function init(serverId, running) {
  const stateLine = root.querySelector('[data-wc-state]');
  const canChange = 'canChange' in root.dataset; // without it the controls only show
  const clockBox = root.querySelector('[data-wc-clock-box]');
  const clockEl = root.querySelector('[data-wc-clock]');
  const phaseEl = root.querySelector('[data-wc-phase]');
  const dayWrap = root.querySelector('[data-wc-day-wrap]');
  const dayEl = root.querySelector('[data-wc-day]');

  // ------------------------------------------------------------- game clock
  let ticks = null; // current daytime ticks (0-23999), advanced locally
  let day = null;
  let frozen = false; // daylight cycle paused - stop the local ticking
  let lastSyncTicks = null;

  function phaseOf(t) {
    return t < 6000 ? 'Morning' : t < 12000 ? 'Afternoon' : t < 13800 ? 'Sunset' : t < 22200 ? 'Night' : 'Sunrise';
  }
  function clockOf(t) {
    const h24 = Math.floor(t / 1000 + 6) % 24;
    const m = Math.floor(((t % 1000) / 1000) * 60);
    const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
    return `${h12}:${String(m).padStart(2, '0')} ${h24 < 12 ? 'AM' : 'PM'}`;
  }
  function renderClock() {
    if (ticks === null) return;
    clockBox.classList.remove('hidden');
    clockBox.classList.add('flex');
    clockEl.textContent = clockOf(ticks);
    phaseEl.textContent = frozen ? `${phaseOf(ticks)} (clock paused)` : phaseOf(ticks);
    if (day) {
      dayWrap.classList.remove('hidden');
      dayEl.textContent = day;
    }
  }

  // Only ask the server to read the gamerules whose chips are actually on
  // screen - the "Show All World Rules" section stays unqueried until it is
  // opened. Each read is an RCON round trip, so this keeps the ~30s poll light.
  function visibleRules() {
    const seen = new Set();
    root.querySelectorAll('[data-wc-toggle]').forEach((chip) => {
      const rule = chip.dataset.rule;
      if (!rule) return;
      const box = chip.closest('details');
      if (box && !box.open) return;
      seen.add(rule);
    });
    if (root.querySelector('[data-wc-all]')?.open)
      root.querySelectorAll('[data-wc-number]').forEach((el) => seen.add(el.dataset.wcNumber));
    return [...seen];
  }

  async function refreshState() {
    // Below xl the whole rail is a collapsed <details>; nothing is on screen,
    // so there is nothing to read (an empty list would otherwise mean "all
    // ~40 rules", one RCON round trip each, every poll, on every phone).
    const rail = root.closest('details#wc-rail') || document.getElementById('wc-rail');
    if (rail && rail.tagName === 'DETAILS' && (!rail.open || !rail.getClientRects().length)) return; // closed, or folded
    try {
      const rules = visibleRules();
      const qs = rules.length ? `?rules=${encodeURIComponent(rules.join(','))}` : '';
      const res = await fetch(`/api/servers/${serverId}/world/state${qs}`);
      const data = await res.json();
      // Offline: the server is stopped and these are the last-saved values read
      // from level.dat. Show them (the fieldset is disabled, so read-only) with
      // a clear note; a running server that just can't be reached lands here too.
      if (data.ok && data.offline) {
        renderOffline(data.state);
        return;
      }
      if (!data.ok || !data.running) {
        stateLine.classList.remove('hidden');
        stateLine.textContent = 'The world state is not available yet. The server may still be starting.';
        return;
      }
      const s = data.state;
      if (typeof s.timeTicks === 'number') {
        // Frozen? Trust the gamerule when the server reports it; otherwise
        // (26.x uses /time pause, not a gamerule) infer it: two syncs with the
        // exact same tick means the clock is not moving.
        if (s.doDaylightCycle === false) frozen = true;
        else if (s.doDaylightCycle === true) frozen = false;
        else frozen = lastSyncTicks !== null && s.timeTicks === lastSyncTicks;
        lastSyncTicks = s.timeTicks;
        ticks = s.timeTicks;
        if (s.day) day = s.day;
        // 26.x doesn't expose doDaylightCycle as a readable gamerule (it moved to
        // /time pause|resume), so its chip would sit blank forever. Fall back to
        // the freeze inference the clock already computed.
        if (s.doDaylightCycle === undefined) s.doDaylightCycle = !frozen;
        renderClock();
        stateLine.classList.add('hidden');
      } else {
        // Say what is actually known - "loaded" while the clock stays hidden
        // asserted a success the user can't see.
        stateLine.textContent = 'Connected. This server version does not report the world clock.';
      }
      applyChips(s);
      applyNumbers(s);
      applyPvpKind(s, true);
      applyDifficulty(s);
      // Rules this Minecraft version does not have: hide their chips outright
      // (they are neither on, off, nor unread) so the rail only shows what the
      // server can actually change.
      const unsupported = new Set(Array.isArray(data.unsupported) ? data.unsupported : []);
      root.querySelectorAll('[data-wc-toggle]').forEach((chip) => {
        chip.hidden = unsupported.has(chip.dataset.rule);
      });
      root.querySelectorAll('[data-wc-number]').forEach((el) => {
        el.closest('[data-wc-number-row]').classList.toggle('hidden', unsupported.has(el.dataset.wcNumber));
      });
      // Some rules could not be read this cycle - say so instead of leaving
      // their chips looking authoritative. This holds on a running server too:
      // the clock lives in its own box, so this line doesn't hide it.
      if (data.degraded) {
        stateLine.classList.remove('hidden');
        stateLine.textContent = 'Some world settings could not be read just now. They will refresh on the next check.';
      }
    } catch {
      stateLine.classList.remove('hidden');
      stateLine.textContent = 'The world state is not available right now.';
    }
  }

  // Reflect gamerule states on the toggle chips: aria-pressed carries the state
  // (the CSS chip[aria-pressed] rule styles it), data-tip explains it.
  //
  // A rule missing from `s` was NOT read this cycle (collapsed "all rules"
  // section, a flaked RCON read, or a rule this server version doesn't expose).
  // Leaving the chip as-is and flagging it "unknown" is honest; forcing it to
  // look off would both misreport the status and make the next click send the
  // wrong -on/-off action.
  function applyChips(s, { readonly = false } = {}) {
    root.querySelectorAll('[data-wc-toggle]').forEach((chip) => {
      const value = s[chip.dataset.rule];
      if (value === undefined) {
        if (chip.dataset.on === undefined) chip.dataset.wcUnknown = '1';
        return;
      }
      delete chip.dataset.wcUnknown;
      chip.dataset.on = value ? '1' : '0';
      chip.setAttribute('aria-pressed', String(value === true));
      if (!canChange) {
        chip.dataset.tip = value ? 'On.' : 'Off.';
      } else if (chip.dataset.rule === 'pvp' && !s.pvpLive) {
        chip.dataset.tip = value
          ? 'On. Click to turn off (applies on the next restart).'
          : 'Off. Click to turn on (applies on the next restart).';
      } else {
        chip.dataset.tip = readonly
          ? value
            ? 'On (last saved). Start the server to change it.'
            : 'Off (last saved). Start the server to change it.'
          : value
            ? 'On. Click to turn off.'
            : 'Off. Click to turn on.';
      }
    });
  }

  // The number rules: show what the server has, but never over what is being typed.
  function applyNumbers(s) {
    root.querySelectorAll('[data-wc-number]').forEach((el) => {
      const value = s[el.dataset.wcNumber];
      if (typeof value !== 'number' || el === document.activeElement) return;
      el.value = String(value);
      el.dataset.saved = String(value);
      fieldError(el, ''); // it was about the number that stood here
    });
  }

  // PvP is a game rule on newer versions: then it is live, and like every other rule
  // it needs a running server. On older ones it is read from a file at the next start.
  function applyPvpKind(s, isLive) {
    root.querySelectorAll('[data-wc-pvp-later]').forEach((el) => el.classList.toggle('hidden', s.pvpLive !== false));
    const chip = root.querySelector('[data-rule="pvp"]');
    if (chip) chip.disabled = s.pvpLive === true && !isLive;
  }

  // Difficulty is a pick-one row of plain [data-wc] buttons (not toggles), so
  // carry the active one in aria-pressed the same way the chips do.
  function applyDifficulty(s) {
    if (!s.difficulty) return;
    root.querySelectorAll('[data-wc^="difficulty-"]').forEach((btn) => {
      btn.setAttribute('aria-pressed', String(btn.dataset.wc === `difficulty-${s.difficulty}`));
    });
  }

  // Stopped server: values came from level.dat. The clock is frozen at whatever
  // was last saved, so don't start the local ticking.
  function renderOffline(s) {
    frozen = true;
    if (typeof s.timeTicks === 'number') {
      ticks = s.timeTicks;
      if (s.day) day = s.day;
      renderClock();
      phaseEl.textContent = `${phaseOf(s.timeTicks)} · last saved`;
    }
    applyChips(s, { readonly: true });
    applyNumbers(s);
    applyPvpKind(s, false);
    applyDifficulty(s);
    stateLine.classList.remove('hidden');
    stateLine.textContent = `Server offline, showing the last saved world settings.${
      canChange ? ' Difficulty can be changed now, the rest once it runs.' : ''
    }`;
  }

  async function quick(action, el) {
    const restore = setBusy(el); // spinner in place of the chip content
    try {
      const res = await fetch(`/api/servers/${serverId}/world/quick`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      // A proxy 502/504 page or a 413 is not JSON - fall back to a plain message
      // instead of surfacing "Unexpected token '<'" to the user.
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.error || 'That command could not be run. Please try again.');
      toast(data.label);
      // Written to a file the game reads when it starts: say that it waits for that.
      if (data.needsRestart) root.querySelector('[data-wc-pvp-pending]')?.classList.remove('hidden');
      // Interventions change the clock/pause state - resync right away and
      // reset freeze inference so the next sync doesn't misread a /time set.
      if (action === 'daycycle-on') frozen = false;
      if (action === 'daycycle-off') frozen = true;
      lastSyncTicks = null;
      await refreshState();
    } catch (err) {
      toast(err.message, { kind: 'error' });
    } finally {
      restore();
    }
  }

  root.addEventListener('change', async (e) => {
    const input = e.target.closest('[data-wc-number]');
    if (!input) return;
    if (input.value === input.dataset.saved && input.value !== '') {
      fieldError(input, '');
      return;
    }
    // An empty field is not a zero, and the game would take the zero.
    if (input.value === '' || !input.validity.valid) {
      fieldError(input, `Enter a whole number from ${input.min} to ${input.max}.`);
      return;
    }
    fieldError(input, '');
    input.disabled = true;
    try {
      const data = await request(
        'POST',
        `/api/servers/${serverId}/world/rule`,
        { rule: input.dataset.wcNumber, value: Number(input.value) },
        'change that rule'
      );
      input.dataset.saved = input.value;
      toast(data.label);
    } catch (err) {
      if (input.dataset.saved !== undefined) input.value = input.dataset.saved;
      toast(err.message, { kind: 'error' });
    } finally {
      input.disabled = false;
    }
  });

  root.addEventListener('click', (e) => {
    const direct = e.target.closest('[data-wc]');
    if (direct) {
      quick(direct.dataset.wc, direct);
      return;
    }
    const chip = e.target.closest('[data-wc-toggle]');
    if (chip) {
      const turnOn = chip.dataset.on !== '1';
      quick(`${chip.dataset.wcToggle}-${turnOn ? 'on' : 'off'}`, chip);
    }
  });

  // Opening "Show All World Rules" pulls in a batch of rules we haven't read
  // yet - refresh right away so their chips aren't blank.
  root.querySelector('[data-wc-all]')?.addEventListener('toggle', (e) => {
    if (e.target.open) refreshState();
  });

  refreshState();
  // A collapsed rail (phones, narrow windows) skipped the read above; read
  // the moment it is opened.
  document.getElementById('wc-rail')?.addEventListener('toggle', (e) => {
    if (e.target.open) refreshState();
  });
  fold?.addEventListener('click', refreshState); // folding reads nothing
  if (running) {
    // Local tick: one real second ≈ 20 game ticks. Resync over RCON every 30s.
    setInterval(() => {
      if (frozen || ticks === null || document.hidden) return;
      ticks += 20;
      if (ticks >= 24000) {
        ticks -= 24000;
        if (day) day += 1;
      }
      renderClock();
    }, 1000);
    setInterval(() => {
      if (!document.hidden) refreshState();
    }, 30000);
  }
}
