// Per-server Worlds tab: snapshot/upload, install from library, and per-world
// actions (activate, download, duplicate, copy-to, rename, reset, delete).
import { toast } from '../lib/toast.js';
import { askText } from '../lib/ask.js';
import { checkFields, fieldError } from '../lib/forms.js';
import { openModal } from '../lib/modal.js';
import { confirmDialog } from '../lib/confirm.js';
import { copyDone } from '../lib/leftOut.js';
import { runTask } from '../lib/progress.js';
import { request } from '../lib/request.js';
import { setBusy, withBusy } from '../lib/loading.js';
import { escapeHtml } from '../lib/format.js';
import {
  serverOptions,
  fmtBytes,
  postJSON,
  uploadWorldModal,
  extractWorldModal,
  installWorldModal,
  installWithConfirm,
} from './worlds.js';

const root = document.querySelector('[data-worlds-server]');
if (root) init(root.dataset.worldsServer, root.dataset.worldsServerName, root.dataset.worldsStatus);

function init(serverId, serverName, serverStatus) {
  const base = `/api/servers/${serverId}/worlds`;
  const reload = () => setTimeout(() => location.reload(), 700);
  const isRunning = ['running', 'starting', 'unhealthy', 'stalled'].includes(serverStatus);

  // ---- Header actions ----
  document.getElementById('worlds-extract')?.addEventListener('click', () => {
    extractWorldModal({ serverId, onDone: reload });
  });
  document.getElementById('worlds-upload')?.addEventListener('click', () => {
    uploadWorldModal({ onDone: reload });
  });

  // ---- Library section: install here ----
  document.getElementById('worlds-table')?.addEventListener('click', (e) => {
    const row = e.target.closest('[data-lib-install]')?.closest('[data-world-row]');
    if (row) installWorldModal(row.dataset.id, row.dataset.name, { serverId, onDone: reload });
  });

  // ---- Per-world actions, in the row and in its menu (which opens outside the table) ----
  document.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-world-act]');
    if (!btn) return;
    const act = btn.dataset.worldAct;
    const { world, size } = (btn.closest('[data-world-row]') || btn).dataset;

    if (act === 'activate') {
      const ok = await confirmDialog({
        title: `Activate "${world}"?`,
        message: `The server will load "${world}" on its next start.${isRunning ? ' The server must be stopped first.' : ''}`,
        confirmLabel: 'Activate',
      });
      if (!ok) return;
      const res = await withBusy(btn, () => postJSON(`${base}/activate`, { world }));
      if (res) {
        toast(`"${world}" is now the active world. It loads on the next start.`);
        reload();
      }
    } else if (act === 'download') {
      // Navigation download - no completion event exists, so busy the button
      // for the snapshot-prep window instead of leaving a dead-looking click.
      toast('Preparing a consistent snapshot. The download starts when it is ready…', { kind: 'info', timeout: 8000 });
      const restore = setBusy(btn);
      setTimeout(restore, 8000);
      location.href = `${base}/${encodeURIComponent(world)}/download`;
    } else if (act === 'duplicate') {
      const ok = await confirmDialog({
        title: `Duplicate "${world}"?`,
        message: 'Makes a full copy of this world, including every dimension, on this server.',
        detail: `Needs ~${fmtBytes(size)} of additional disk space.`,
        confirmLabel: 'Duplicate',
      });
      if (!ok) return;
      // The menu it was picked from is closed: the button that opens it waits, also until the page reloads.
      const row = [...document.querySelectorAll('#server-worlds-table [data-world-row]')].find(
        (r) => r.dataset.world === world
      );
      const restore = setBusy(row?.querySelector('[data-menu]'));
      toast(`Duplicating "${world}"…`, { kind: 'info', timeout: 8000 });
      const res = await postJSON(`${base}/duplicate`, { world });
      if (!res) restore();
      else {
        copyDone(`Duplicated as "${res.name}" (${fmtBytes(res.sizeBytes)}).`, res.leftOut, reload);
      }
    } else if (act === 'copy') {
      copyToModal(world);
    } else if (act === 'rename') {
      renameModal(world);
    } else if (act === 'shrink') {
      shrinkModal(world);
    } else if (act === 'reset') {
      resetModal(world, size);
    } else if (act === 'delete') {
      const ok = await confirmDialog({
        title: `Delete world "${world}"?`,
        message: 'Removes this world and all of its dimensions from the server. It is not the active world.',
        detail: `${fmtBytes(size)} will be freed. No automatic backup is taken for worlds that aren't active.`,
        confirmLabel: 'Delete World',
        danger: true,
        requireText: world,
      });
      if (!ok) return;
      const restore = setBusy(btn);
      try {
        const data = await request('DELETE', `${base}/${encodeURIComponent(world)}`, undefined, 'delete that world');
        toast(`World "${world}" deleted (${fmtBytes(data.freedBytes)} freed).`);
        reload();
      } catch (err) {
        toast(err.message, { kind: 'error', timeout: 9000 });
      } finally {
        restore();
      }
    }
  });

  // ---- Copy to another server ----
  function copyToModal(world) {
    const targets = serverOptions().filter((s) => s.id !== serverId);
    if (!targets.length) return toast('No other servers to copy to.', { kind: 'info' });

    const content = document.createElement('div');
    content.innerHTML = `
      <label class="label" for="wc-target">Target server</label>
      <select class="input" id="wc-target" data-c-target data-label="Copy world to server">
        ${targets.map((s) => `<option value="${escapeHtml(s.id)}" data-desc="${escapeHtml(s.flavor)} · ${escapeHtml(s.status)}">${escapeHtml(s.name)}</option>`).join('')}
      </select>
      <label class="label mt-3" for="wc-mode">Install mode on the target</label>
      <select class="input" id="wc-mode" data-c-mode data-label="Install mode">
        <option value="replace" data-desc="Target must be stopped. Its current world is backed up first.">Replace Target's World</option>
        <option value="alongside" data-desc="Adds it next to the target's worlds. Activate it later.">Install Alongside</option>
      </select>
      <div class="mt-3 hidden" data-c-namewrap>
        <label class="label" for="wc-name">World folder name on the target</label>
        <input class="input" id="wc-name" data-c-name value="${escapeHtml(world)}" autocomplete="off">
      </div>
      <p class="help">Works while this server is running. The panel takes a consistent snapshot, then installs it on the target through the library.</p>
      <div class="mt-3 hidden" data-c-progress><div class="meter meter-indeterminate"><div class="bg-grass-500" style="width:25%"></div></div></div>`;

    const mode = content.querySelector('[data-c-mode]');
    mode.addEventListener('change', () => {
      content.querySelector('[data-c-namewrap]').classList.toggle('hidden', mode.value !== 'alongside');
    });

    openModal({
      title: `Copy "${world}" to Another Server`,
      content,
      submitOnEnter: true,
      actions: [
        { label: 'Cancel', kind: 'ghost' },
        {
          label: 'Copy World',
          kind: 'primary',
          busyLabel: 'Copying…',
          onClick: async () => {
            const name = content.querySelector('[data-c-name]');
            const body = {
              world,
              targetServerId: content.querySelector('[data-c-target]').value,
              mode: mode.value,
            };
            if (mode.value === 'alongside') {
              body.newName = name.value.trim();
              if (!body.newName) {
                fieldError(name, 'Give the copied world a folder name.');
                name.focus();
                return false;
              }
            }
            content.querySelector('[data-c-progress]').classList.remove('hidden');
            const done = await installWithConfirm(`${base}/copy-to`, body, name, {
              world,
              from: serverOptions().find((s) => s.id === serverId)?.name || 'this server',
            });
            if (!done) {
              content.querySelector('[data-c-progress]').classList.add('hidden');
              return false;
            }
            copyDone(
              `"${world}" copied and installed as "${done.installedAs}" (${fmtBytes(done.sizeBytes)}).`,
              done.leftOut,
              reload
            );
          },
        },
      ],
    });
  }

  // ---- Rename ----
  function renameModal(world) {
    askText({
      title: 'Rename World',
      label: `New name for "${world}"`,
      value: world,
      required: 'Give the world a name.',
      help: 'The server must be stopped. Every dimension folder is renamed too, and if this is the active world, the server is pointed at the new name.',
      submit: 'Rename',
      busy: 'Renaming…',
      run: async (newName) => {
        const res = await request('POST', `${base}/rename`, { world, newName }, 'rename that world');
        toast(`World renamed to "${res.name}".`);
        reload();
      },
    });
  }

  // ---- Shrink (remove rarely-visited chunks) ----
  function shrinkModal(world) {
    const content = document.createElement('div');
    content.innerHTML = `
      <p class="text-sm">This removes parts of <b>${escapeHtml(world)}</b> that players have barely
        spent time in, so the world takes less space on disk. Minecraft rebuilds a removed area from
        the seed the next time someone travels there.</p>
      <p class="help mt-2"><b>Back up first</b>. Anything a player built but barely stood in would be
        removed too.</p>
      <div class="mt-3 grid gap-3 sm:grid-cols-2">
        <div>
          <label class="label" for="sh-secs">Remove chunks visited under</label>
          <div class="flex items-center gap-1.5">
            <input class="input w-32" id="sh-secs" type="number" inputmode="numeric" min="1" max="3600" value="30" required data-stepper>
            <span class="text-sm text-ink-faint">seconds</span>
          </div>
        </div>
        <div>
          <label class="label" for="sh-keep">Always keep spawn (chunks)</label>
          <input class="input w-32" id="sh-keep" type="number" inputmode="numeric" min="0" max="256" value="8" required data-stepper>
        </div>
      </div>
      ${
        isRunning
          ? `<label class="notice notice-warn mt-3 flex items-center gap-2 text-sm">
               <input type="checkbox" class="msm-check" id="sh-wrap">
               The server is running, so stop it, shrink the world, then start it again.
             </label>`
          : '<p class="help mt-2">The server is stopped, so the shrink runs directly.</p>'
      }
      <div class="mt-3 hidden rounded-md border border-line bg-inset/40 px-3 py-2 text-sm" data-sh-result></div>`;
    const resultEl = content.querySelector('[data-sh-result]');
    const opts = () => ({
      minInhabitedTicks: Math.round(Number(content.querySelector('#sh-secs').value) * 20),
      spawnKeepChunks: Math.round(Number(content.querySelector('#sh-keep').value)),
    });

    openModal({
      title: `Shrink "${world}"`,
      content,
      actions: [
        { label: 'Cancel', kind: 'ghost' },
        {
          label: 'Preview',
          kind: 'ghost',
          busyLabel: 'Checking…',
          onClick: async () => {
            if (!checkFields(content)) return false;
            // A dry run never touches the server, so it works while it's running too.
            const res = await postJSON(`${base}/${encodeURIComponent(world)}/shrink`, { dryRun: true, ...opts() });
            if (!res) return false;
            resultEl.classList.remove('hidden');
            const dims =
              Array.isArray(res.dimensions) && res.dimensions.length > 1
                ? ` across ${res.dimensions.length} dimensions`
                : '';
            const unreadable = res.chunksUnreadable
              ? ` ${res.chunksUnreadable.toLocaleString()} chunk(s) could not be read (unsupported compression) and will be kept.`
              : '';
            resultEl.textContent = res.chunksRemoved
              ? `About ${res.chunksRemoved.toLocaleString()} chunks (~${fmtBytes(res.bytesFreed)}) would be removed, from ${res.regionsScanned} region file(s)${dims}.${unreadable}`
              : `Nothing to remove: every chunk in this world has been visited long enough.${unreadable}`;
            return false; // keep the modal open
          },
        },
        {
          label: 'Shrink World',
          kind: 'primary',
          busyLabel: 'Shrinking…',
          onClick: async () => {
            const wrap = isRunning && content.querySelector('#sh-wrap').checked;
            if (!checkFields(content)) return false;
            if (isRunning && !wrap) {
              fieldError(content.querySelector('#sh-wrap'), 'Tick this, or stop the server first.');
              return false;
            }
            try {
              const r = await runTask({
                title: `Shrinking "${world}"…`,
                start: () =>
                  request(
                    'POST',
                    `${base}/${encodeURIComponent(world)}/shrink`,
                    { ...opts(), autoStopStart: Boolean(wrap) },
                    'shrink that world'
                  ),
              });
              toast(
                r && r.chunksRemoved
                  ? `Removed ${r.chunksRemoved.toLocaleString()} chunks, freeing ${fmtBytes(r.bytesFreed)}.${r.restarted ? ' Server restarted.' : ''}`
                  : `No rarely-visited chunks to remove.${r && r.restarted ? ' Server restarted.' : ''}`
              );
              reload();
            } catch (err) {
              if (err.dismissed) return true; // task tray took over
              toast(err.message || 'The world could not be shrunk. Please try again.', {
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

  // ---- Reset / re-roll (active world) ----
  function resetModal(world, size) {
    const content = document.createElement('div');
    content.className = 'space-y-3 text-sm';
    content.innerHTML = `
      <p>Deletes the world "${escapeHtml(world)}" and all of its dimensions, then the server generates a fresh one on its next start. The server must be stopped.</p>
      <div class="rounded-md border border-line bg-raised p-2.5 text-xs text-ink-soft">${fmtBytes(size)} will be cleared.</div>
      <div>
        <label class="label" for="rw-seedmode">Seed</label>
        <select class="input" id="rw-seedmode" data-label="Seed">
          <option value="random" selected>New Random Seed (Re-Roll)</option>
          <option value="keep">Keep the Current Seed</option>
          <option value="custom">Custom Seed…</option>
        </select>
      </div>
      <div class="hidden" id="rw-customwrap">
        <label class="label" for="rw-seed">Custom seed</label>
        <input class="input font-mono" id="rw-seed" placeholder="e.g. 12345 or any text" autocomplete="off">
        <p class="help">Numbers and text both work. Minecraft converts text seeds to a number.</p>
      </div>
      <div>
        <label class="label" for="rw-leveltype">World type</label>
        <select class="input" id="rw-leveltype" data-label="World type">
          <option value="" selected>Keep Current</option>
          <option value="DEFAULT">Default</option>
          <option value="FLAT">Superflat</option>
          <option value="LARGEBIOMES">Large Biomes</option>
          <option value="AMPLIFIED">Amplified</option>
        </select>
        <p class="help">More world-generation options (generator settings, structures, the Nether, and so on) live in Settings → World.</p>
      </div>
      <label class="flex cursor-pointer items-center gap-2">
        <span class="msm-toggle"><input type="checkbox" id="rw-backup" checked><span></span></span>
        <span>Take a Safety Backup First</span>
      </label>`;
    const seedMode = content.querySelector('#rw-seedmode');
    const customWrap = content.querySelector('#rw-customwrap');
    seedMode.addEventListener('change', () => customWrap.classList.toggle('hidden', seedMode.value !== 'custom'));
    openModal({
      title: `Reset World "${world}"?`,
      content,
      actions: [
        { label: 'Cancel', kind: 'ghost' },
        {
          label: 'Reset World',
          kind: 'danger',
          busyLabel: 'Resetting…',
          onClick: async () => {
            const mode = seedMode.value;
            const seedField = content.querySelector('#rw-seed');
            const seed = seedField.value.trim();
            if (mode === 'custom' && !seed) {
              fieldError(seedField, 'Enter a seed, or pick another seed option.');
              seedField.focus();
              return false;
            }
            const levelType = content.querySelector('#rw-leveltype').value;
            const res = await postJSON(`${base}/reset`, {
              seedMode: mode,
              seed,
              levelType: levelType || undefined,
              backup: content.querySelector('#rw-backup').checked,
            });
            if (!res) return false;
            const what =
              res.seedMode === 'keep' && res.keptSeed
                ? `seed ${res.keptSeed} kept`
                : res.seed
                  ? `custom seed ${res.seed}`
                  : 'a new random seed';
            toast(
              `World reset with ${what}${res.levelType ? `, type ${res.levelType}` : ''} (${fmtBytes(res.freedBytes)} cleared).`
            );
            reload();
          },
        },
      ],
    });
  }
}
