// Commands tab: custom chat commands (!rtp2 …). CRUD modal with dynamic
// per-action panels, per-command test runs, prefix setting. Mutations hit
// /api/servers/:id/chat-commands and reload the tab.
import { toast } from '../lib/toast.js';
import { friendlyError } from '../lib/errors.js';
import { openModal } from '../lib/modal.js';
import { confirmDialog } from '../lib/confirm.js';
import { withBusy } from '../lib/loading.js';
import { PLAYER_NAME_RE } from '../lib/playerName.js';
import { escapeHtml as esc } from '../lib/format.js';
import { fieldError, showErrors } from '../lib/forms.js';
import { reveal } from '../lib/motion.js';

const root = document.querySelector('[data-commands-root]');
if (root) init(root);

function init(root) {
  const serverId = root.dataset.serverId;
  let prefix = root.dataset.prefix || '!';
  const running = root.dataset.running === '1';

  let commands = [];
  try {
    commands = JSON.parse(document.getElementById('chat-commands-data').textContent) || [];
  } catch {
    /* island missing - actions still work */
  }
  const rowFor = (id) => root.querySelector(`[data-cc-row][data-id="${CSS.escape(id)}"]`);

  async function api(method, path, body) {
    const res = await fetch(`/api/servers/${serverId}/chat-commands${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      const err = new Error(data.error || friendlyError(res, { action: 'save that command' }));
      throw Object.assign(err, { status: res.status });
    }
    return data;
  }

  function refresh(message) {
    toast(message);
    setTimeout(() => location.reload(), 700);
  }

  function fail(err) {
    toast(err instanceof TypeError ? friendlyError(err, { action: 'reach the panel' }) : err.message, {
      kind: 'error',
    });
  }

  // "minecraft:snowy_plains" / "#minecraft:village" → "Snowy plains"
  function pretty(id) {
    const base = String(id).replace(/^#/, '').split(':').pop().split('/').pop().replace(/_/g, ' ');
    return base.charAt(0).toUpperCase() + base.slice(1);
  }

  // ------------------------------------------------------------------ prefix
  const prefixInput = document.getElementById('cc-prefix');
  const prefixSave = document.getElementById('cc-prefix-save');
  if (prefixSave) {
    prefixInput.addEventListener('keydown', (e) => {
      // Enter also commits the value (a change event), which would take a new error away again: save after it.
      if (e.key === 'Enter') setTimeout(() => prefixSave.click());
    });
    prefixSave.addEventListener('click', async () => {
      const value = prefixInput.value.trim();
      if (!/^[!.#+?$%&*~^=-]{1,2}$/.test(value)) {
        fieldError(prefixInput, 'Use one or two characters from ! . # + ? $ % & * ~ ^ = or a hyphen.');
        prefixInput.focus();
        return;
      }
      fieldError(prefixInput);
      try {
        await withBusy(prefixSave, 'Saving…', () => api('PUT', '/prefix', { prefix: value }));
        // Patch every rendered trigger in place - a full reload for a
        // one-character setting flashed the page and lost scroll position.
        prefix = value;
        root.dataset.prefix = value;
        for (const row of root.querySelectorAll('[data-cc-row]')) {
          const cmd = commands.find((c) => c.id === row.dataset.id);
          const cell = row.querySelector('[data-cc-trigger]');
          if (cmd && cell) cell.textContent = prefix + cmd.trigger;
        }
        const sample = root.querySelector('[data-cc-prefix-sample]');
        if (sample) sample.textContent = `${prefix}rtp2`;
        toast(`Commands now start with "${value}".`);
      } catch (err) {
        fail(err);
      }
    });
  }

  // ------------------------------------- structure/biome lists (lazy, cached)
  let structuresPromise = null;
  let biomesPromise = null;
  function loadStructures() {
    structuresPromise ||= fetch(`/api/servers/${serverId}/players/structures`)
      .then((r) => r.json())
      .then((d) => d.structures || [])
      .catch(() => []);
    return structuresPromise;
  }
  function loadBiomes() {
    biomesPromise ||= fetch(`/api/servers/${serverId}/players/biomes`)
      .then((r) => r.json())
      .then((d) => d.biomes || [])
      .catch(() => []);
    return biomesPromise;
  }

  // -------------------------------------------------------- add / edit modal
  function commandModal(existing) {
    // Seed each action panel ONLY from params saved for THAT action -
    // maxDistance means "RTP ring" on one and "structure search radius" on the
    // other, and cross-seeding bled one into the other when switching panels.
    const p = (existing && existing.params) || {};
    const pFor = (action) => (existing && existing.action === action ? p : {});
    const pRtp = pFor('rtp');
    const pStruct = pFor('structure');
    const content = document.createElement('div');
    content.className = 'space-y-4 text-sm';
    content.innerHTML = `
      <div class="grid items-start gap-3 sm:grid-cols-[10rem_minmax(0,1fr)]">
        <div>
          <label class="label" for="cc-f-trigger">Trigger</label>
          <div class="relative" data-cc-trigger-box>
            <span class="pointer-events-none absolute inset-y-0 left-2.5 grid place-items-center font-mono text-ink-faint" data-f="prefix-preview">${esc(prefix)}</span>
            <input class="input ${prefix.length > 1 ? 'pl-10' : 'pl-7'} font-mono" id="cc-f-trigger" data-f="trigger" maxlength="24" autocomplete="off" spellcheck="false" placeholder="rtp2" value="${esc(existing ? existing.trigger : '')}">
          </div>
        </div>
        <div>
          <label class="label" for="cc-f-description">Description (optional)</label>
          <input class="input" id="cc-f-description" data-f="description" maxlength="200" placeholder="Random teleport, 500-5000 blocks" value="${esc(existing ? existing.description : '')}">
        </div>
      </div>

      <div>
        <label class="label" for="cc-f-action">Action</label>
        <select class="input" id="cc-f-action" data-f="action" data-label="Action">
          <option value="rtp">Random Teleport (built-in)</option>
          <option value="structure">Teleport to a Structure</option>
          <option value="biome">Teleport to a Biome</option>
          <option value="console">Run Console Commands</option>
        </select>
      </div>

      <div data-cc-panel="rtp" class="space-y-3">
        <div class="grid grid-cols-2 items-start gap-3">
          <div><label class="label" for="cc-f-min">Nearest (blocks)</label><input class="input" id="cc-f-min" type="number" data-f="minDistance" min="0" max="999999" step="100" value="${Number(pRtp.minDistance ?? 500)}" data-stepper></div>
          <div><label class="label" for="cc-f-max">Farthest (blocks)</label><input class="input" id="cc-f-max" type="number" data-f="maxDistance" min="0" max="1000000" step="100" value="${Number(pRtp.maxDistance ?? 5000)}" data-stepper></div>
        </div>
        <div>
          <label class="label" for="cc-f-center">Around</label>
          <select class="input" id="cc-f-center" data-f="center" data-label="Around">
            <option value="player">The Player's Current Position</option>
            <option value="origin">World Center (0, 0)</option>
          </select>
        </div>
        <p class="help">Lands the player safely on the surface at a random point between the two distances. A point in the ocean is picked again.</p>
      </div>

      <div data-cc-panel="structure" class="hidden space-y-3">
        <div>
          <label class="label" for="cc-f-structure">Structure</label>
          <select class="input" id="cc-f-structure" data-f="structure" data-label="Structure"><option value="">Loading structures…</option></select>
        </div>
        <div class="grid items-start gap-3 sm:grid-cols-2">
          <div><label class="label" for="cc-f-radius">Search radius (blocks)</label><input class="input" id="cc-f-radius" type="number" data-f="structMaxDistance" min="0" max="1000000" step="100" value="${Number(pStruct.maxDistance ?? 5000)}" data-stepper></div>
          <label class="flex cursor-pointer items-center gap-2 sm:mt-8"><input type="checkbox" class="msm-check" data-f="structRandom" ${pStruct.random === false ? '' : 'checked'}> A Random One, Not the Nearest</label>
        </div>
      </div>

      <div data-cc-panel="biome" class="hidden space-y-3">
        <div>
          <label class="label" for="cc-f-biome">Biome</label>
          <select class="input" id="cc-f-biome" data-f="biome" data-label="Biome"><option value="">Loading biomes…</option></select>
          <p class="mt-1 text-xs text-ink-faint">Searches out from the player's position and lands them on the surface of the nearest matching biome.</p>
        </div>
      </div>

      <div data-cc-panel="console" class="hidden space-y-3">
        <div>
          <label class="label" for="cc-f-commands">Console commands (one per line, run in order)</label>
          <textarea class="input min-h-28 font-mono text-xs" id="cc-f-commands" data-f="commands" rows="4" spellcheck="false" placeholder="give {player} minecraft:golden_apple 1&#10;tell {player} Enjoy!">${esc(Array.isArray(p.commands) ? p.commands.join('\n') : '')}</textarea>
          <p class="mt-1 text-xs text-ink-faint">
            Placeholders: <code class="font-mono">{player}</code> = who typed it, <code class="font-mono">{arg1}</code> to <code class="font-mono">{arg3}</code> = words after the trigger
            (sanitized; blank when absent). Commands starting with stop / op / deop / ban / pardon / whitelist require the Ops permission level.
          </p>
        </div>
      </div>

      <details class="rounded-md border border-line" ${existing && (existing.msg_pending || existing.msg_success || existing.msg_failure) ? 'open' : ''}>
        <summary class="cursor-pointer px-3 py-2.5 font-medium hover:bg-raised">Messages Whispered to the Player <span class="font-normal text-ink-faint">(optional)</span></summary>
        <div class="space-y-3 border-t border-line p-3">
        <div>
          <label class="label flex items-center gap-1.5" for="cc-f-pending"><span class="size-1.5 rounded-full bg-gold-400"></span> While it runs</label>
          <input class="input" id="cc-f-pending" data-f="msgPending" maxlength="200" placeholder="Looking for a random location…" value="${esc(existing ? existing.msg_pending : '')}">
        </div>
        <div>
          <label class="label flex items-center gap-1.5" for="cc-f-success"><span class="size-1.5 rounded-full bg-grass-500"></span> On success</label>
          <input class="input" id="cc-f-success" data-f="msgSuccess" maxlength="200" placeholder="Teleported {player} to {x}, {z} ({distance} blocks away)" value="${esc(existing ? existing.msg_success : '')}">
        </div>
        <div>
          <label class="label flex items-center gap-1.5" for="cc-f-failure"><span class="size-1.5 rounded-full bg-redstone-500"></span> On failure</label>
          <input class="input" id="cc-f-failure" data-f="msgFailure" maxlength="200" placeholder="Couldn't find a safe spot. Try again in a moment. ({error})" value="${esc(existing ? existing.msg_failure : '')}">
        </div>
        <p class="text-xs text-ink-faint" data-cc-placeholders></p>
        </div>
      </details>

      <div class="grid items-start gap-3 sm:grid-cols-2">
        <div>
          <label class="label" for="cc-f-permission">Who can use it</label>
          <select class="input" id="cc-f-permission" data-f="permission" data-label="Who can use it">
            <option value="everyone">Everyone</option>
            <option value="whitelist">Whitelisted Players</option>
            <option value="ops">Ops Only</option>
          </select>
        </div>
        <div>
          <label class="label" for="cc-f-cooldown">Cooldown (seconds per player)</label>
          <input class="input" id="cc-f-cooldown" type="number" data-f="cooldownSec" min="0" max="86400" value="${Number(existing ? existing.cooldown_sec : 30)}" data-stepper>
          <p class="help">Use 0 for no cooldown.</p>
        </div>
      </div>

      <label class="flex cursor-pointer items-center gap-2"><input type="checkbox" class="msm-check" data-f="enabled" ${!existing || existing.enabled ? 'checked' : ''}> Enabled</label>`;

    const f = (k) => content.querySelector(`[data-f="${k}"]`);
    if (existing) f('action').value = existing.action;
    if (pRtp.center) f('center').value = pRtp.center;
    if (existing) f('permission').value = existing.permission;

    function syncPanels({ animate = true } = {}) {
      const action = f('action').value;
      for (const el of content.querySelectorAll('[data-cc-panel]')) {
        const on = el.dataset.ccPanel === action;
        reveal(el, on, { animate: animate && on }); // the old one goes at once: two at a time would jump
      }
      if (action === 'structure') fillSelect(f('structure'), loadStructures(), p.structure);
      if (action === 'biome') fillSelect(f('biome'), loadBiomes(), p.biome);
      updatePlaceholderHint();
    }
    f('action').addEventListener('change', () => syncPanels());

    const DIM_SHORT = {
      'minecraft:overworld': 'Overworld',
      'minecraft:the_nether': 'Nether',
      'minecraft:the_end': 'End',
    };
    const DIM_ORDER = { 'minecraft:overworld': 0, 'minecraft:the_nether': 1, 'minecraft:the_end': 2 };
    const dimShort = (d) =>
      DIM_SHORT[d] ||
      String(d || '')
        .split(':')
        .pop();

    function fillSelect(sel, promise, selected) {
      if (sel.dataset.loaded) return;
      // items are {id, dimension}; label options "Nether · Crimson Forest", grouped by dimension.
      promise.then((items) => {
        if (!items.length) {
          sel.innerHTML = '<option value="">No list available. Start the server to load it.</option>';
        } else {
          const list = [...items].sort(
            (a, b) =>
              (DIM_ORDER[a.dimension] ?? 9) - (DIM_ORDER[b.dimension] ?? 9) || pretty(a.id).localeCompare(pretty(b.id))
          );
          sel.innerHTML = list
            .map((e) => `<option value="${esc(e.id)}">${esc(dimShort(e.dimension))} · ${esc(pretty(e.id))}</option>`)
            .join('');
          if (selected && list.some((e) => e.id === selected)) sel.value = selected;
          else if (!selected && sel.dataset.f === 'structure') {
            const village = list.find((e) => /village/.test(e.id));
            if (village) sel.value = village.id;
          }
          sel.dataset.loaded = '1';
        }
        sel.dispatchEvent(new Event('change', { bubbles: true })); // resync the enhanced trigger
      });
    }

    /** What to save, or null after showing beside each field what is wrong with it. */
    function collect() {
      const action = f('action').value;
      const trigger = f('trigger').value.trim().toLowerCase();
      const number = (key) => (f(key).validity.badInput || f(key).value === '' ? NaN : Number(f(key).value));
      const distance = (key, least) =>
        number(key) >= least && number(key) <= 1_000_000 ? '' : `Enter a number from ${least} to 1000000.`;
      const lines = f('commands')
        .value.split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      const errors = {
        trigger: /^[a-z0-9_-]{1,24}$/.test(trigger) ? '' : 'Use 1 to 24 letters, digits, hyphens, or underscores.',
        minDistance: '',
        maxDistance: '',
        structure: '',
        structMaxDistance: '',
        biome: '',
        commands: '',
        cooldownSec:
          number('cooldownSec') >= 0 && number('cooldownSec') <= 86400 ? '' : 'Enter a value from 0 to 86400.',
      };
      let params;
      if (action === 'rtp') {
        errors.minDistance = distance('minDistance', 0);
        errors.maxDistance = distance('maxDistance', 16);
        if (!errors.minDistance && !errors.maxDistance && number('maxDistance') <= number('minDistance')) {
          errors.maxDistance = 'Has to be farther than the nearest distance.';
        }
        params = {
          minDistance: number('minDistance'),
          maxDistance: number('maxDistance'),
          center: f('center').value || 'player',
        };
      } else if (action === 'structure') {
        if (!f('structure').value) errors.structure = 'Pick a structure.';
        errors.structMaxDistance = distance('structMaxDistance', 16);
        params = {
          structure: f('structure').value,
          random: f('structRandom').checked,
          maxDistance: number('structMaxDistance'),
        };
      } else if (action === 'biome') {
        if (!f('biome').value) errors.biome = 'Pick a biome.';
        params = { biome: f('biome').value };
      } else {
        if (!lines.length) errors.commands = 'Add at least one console command.';
        else if (lines.length > 10) errors.commands = 'Use 10 console commands or fewer.';
        else if (lines.some((l) => l.length > 200)) errors.commands = 'Keep each command to 200 characters.';
        params = { commands: lines };
      }
      showErrors(content, errors);
      if (Object.values(errors).some(Boolean)) return null;
      return {
        trigger,
        description: f('description').value.trim(),
        action,
        params,
        permission: f('permission').value,
        cooldownSec: Math.floor(number('cooldownSec')),
        enabled: f('enabled').checked,
        // '' clears a message (falls back to the built-in default).
        msgPending: f('msgPending').value.trim(),
        msgSuccess: f('msgSuccess').value.trim(),
        msgFailure: f('msgFailure').value.trim(),
      };
    }

    // Which {placeholders} the success message can use depends on the action.
    const SUCCESS_TOKENS = {
      rtp: '{player} {x} {z} {distance} {dimension}',
      structure: '{player} {structure} {x} {z} {dimension}',
      biome: '{player} {biome} {x} {z} {dimension}',
      console: '{player} {arg1}-{arg3}',
    };
    function updatePlaceholderHint() {
      const el = content.querySelector('[data-cc-placeholders]');
      if (!el) return;
      const action = f('action').value;
      el.innerHTML =
        `Placeholders. While running: <code class="font-mono">{player}</code> <code class="font-mono">{arg1}</code> to <code class="font-mono">{arg3}</code> · ` +
        `On success: ${(SUCCESS_TOKENS[action] || '{player}')
          .split(' ')
          .map((t) => `<code class="font-mono">${esc(t)}</code>`)
          .join(' ')} · ` +
        `On failure: <code class="font-mono">{error}</code>`;
    }

    openModal({
      title: existing ? `Edit ${prefix}${existing.trigger}` : 'Add Chat Command',
      content,
      size: 'lg',
      submitOnEnter: true,
      actions: [
        { label: 'Cancel', kind: 'ghost' },
        {
          label: existing ? 'Save Changes' : 'Create Command',
          kind: 'primary',
          busyLabel: 'Saving…',
          onClick: async () => {
            const body = collect();
            if (!body) return false;
            try {
              if (existing) await api('PATCH', `/${existing.id}`, body);
              else await api('POST', '/', body);
              refresh(`${prefix}${body.trigger} ${existing ? 'saved' : 'created'}.`);
            } catch (err) {
              // A name that is taken, or a console command the server refuses: beside its field.
              if (err.status === 409) showErrors(content, { trigger: err.message });
              else if (err.status === 400 && body.action === 'console') showErrors(content, { commands: err.message });
              else fail(err);
              return false;
            }
          },
        },
      ],
    });

    syncPanels({ animate: false });
  }

  for (const id of ['cc-add', 'cc-add-empty']) {
    const btn = document.getElementById(id);
    if (btn) btn.addEventListener('click', () => commandModal(null));
  }

  // ------------------------------------------------------------- row actions
  root.addEventListener('click', async (e) => {
    const row = e.target.closest('[data-cc-row]');
    if (!row) return;
    const cmd = commands.find((c) => c.id === row.dataset.id);
    if (!cmd) return;

    if (e.target.closest('[data-cc-edit]')) {
      commandModal(cmd);
    } else if (e.target.closest('[data-cc-delete]')) {
      const ok = await confirmDialog({
        title: `Delete ${prefix}${cmd.trigger}?`,
        message: 'Players will no longer be able to use it. This cannot be undone.',
        confirmLabel: 'Delete',
        danger: true,
      });
      if (!ok) return;
      try {
        await withBusy(e.target.closest('[data-cc-delete]'), async () => {
          await api('DELETE', `/${cmd.id}`);
          commands = commands.filter((c) => c.id !== cmd.id);
          if (!commands.length) return refresh(`${prefix}${cmd.trigger} deleted.`); // re-render shows the empty state
          row.remove();
          toast(`${prefix}${cmd.trigger} deleted.`);
        });
      } catch (err) {
        fail(err);
      }
    } else if (e.target.closest('[data-cc-test]')) {
      testModal(cmd);
    }
  });

  // ---------------------------------------------------------- enable toggles
  root.addEventListener('change', async (e) => {
    const toggle = e.target.closest('[data-cc-toggle]');
    if (!toggle) return;
    const row = e.target.closest('[data-cc-row]');
    const cmd = commands.find((c) => c.id === row?.dataset.id);
    if (!cmd) return;
    toggle.disabled = true; // keep the toggle visual - just lock it in flight
    try {
      await api('PATCH', `/${cmd.id}`, { enabled: toggle.checked });
      cmd.enabled = toggle.checked;
      toggle.closest('td').dataset.text = toggle.checked ? 'On' : 'Off'; // what the table filters by
      toast(`${prefix}${cmd.trigger} ${toggle.checked ? 'enabled' : 'disabled'}.`);
    } catch (err) {
      toggle.checked = !toggle.checked;
      fail(err);
    } finally {
      toggle.disabled = false;
    }
  });

  // -------------------------------------------------------------------- test
  function testModal(cmd) {
    if (!running) {
      toast('Start the server to test commands.', { kind: 'error' });
      return;
    }
    const content = document.createElement('div');
    content.className = 'space-y-3 text-sm';
    content.innerHTML = `
      <div>
        <label class="label" for="cc-t-player">Run as player (must be online for teleports)</label>
        <input class="input" id="cc-t-player" data-f="player" maxlength="16" autocomplete="off" spellcheck="false" placeholder="Steve" value="${esc(localStorage.getItem('cc-test-player') || '')}">
      </div>
      <p class="text-xs text-ink-faint">Runs <code class="font-mono">${esc(prefix + cmd.trigger)}</code> right now. Permission and cooldown checks are skipped, and the result is whispered to the player in-game.</p>`;
    openModal({
      title: `Test ${prefix}${cmd.trigger}`,
      content,
      size: 'sm',
      submitOnEnter: true,
      actions: [
        { label: 'Cancel', kind: 'ghost' },
        {
          label: 'Run Now',
          kind: 'primary',
          busyLabel: 'Running…',
          onClick: async ({ body }) => {
            const player = body.querySelector('[data-f="player"]').value.trim();
            if (!PLAYER_NAME_RE.test(player)) {
              showErrors(body, { player: 'Enter a player name: up to 16 letters, digits, and underscores.' });
              return false;
            }
            localStorage.setItem('cc-test-player', player);
            try {
              const { message } = await api('POST', `/${cmd.id}/test`, { player });
              // Only the use-counter changed - bump it in place instead of
              // reloading out from under the success message.
              cmd.uses = (Number(cmd.uses) || 0) + 1;
              const uses = rowFor(cmd.id)?.querySelector('[data-cc-uses]');
              if (uses) {
                uses.textContent = String(cmd.uses);
                uses.closest('td').dataset.value = String(cmd.uses);
              }
              toast(message || `${prefix}${cmd.trigger} ran for ${player}.`);
            } catch (err) {
              fail(err);
              return false;
            }
          },
        },
      ],
    });
  }
}
