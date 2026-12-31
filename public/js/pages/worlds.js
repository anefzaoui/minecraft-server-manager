// World library page: upload archives, extract from servers, install anywhere.
// Also exports the shared world modals used by the per-server Worlds tab.
import { toast } from '../lib/toast.js';
import { friendlyError } from '../lib/errors.js';
import { askText } from '../lib/ask.js';
import { fieldError } from '../lib/forms.js';
import { openModal } from '../lib/modal.js';
import { confirmDialog } from '../lib/confirm.js';
import { copyDone } from '../lib/leftOut.js';
import { enhanceAll } from '../lib/select.js';
import { setBusy } from '../lib/loading.js';
import { fmtBytes, escapeHtml } from '../lib/format.js';
import { request } from '../lib/request.js';

// ---------------------------------------------------------------------------
// Shared helpers (imported by worlds-tab.js)

export function serverOptions() {
  try {
    return JSON.parse(document.getElementById('msm-server-options')?.dataset.options || '[]');
  } catch {
    return [];
  }
}

export { fmtBytes }; // re-export for worlds-tab.js

/** POST for the actions whose errors belong to no field: they are a toast, and the answer is null. */
export async function postJSON(url, body) {
  try {
    return await request('POST', url, body || {}, 'complete that action');
  } catch (err) {
    toast(err.message, { kind: 'error', timeout: 9000 });
    return null;
  }
}

/** A field with what is wrong with it; false, so a dialog's action can return it and stay open. */
function refuse(field, message) {
  fieldError(field, message);
  field.focus();
  return false;
}

const serverSelect = (attr, id, label) => `
  <select class="input" id="${id}" ${attr} data-label="${label}">
    ${serverOptions()
      .map(
        (s) =>
          `<option value="${escapeHtml(s.id)}" data-desc="${escapeHtml(s.flavor)} · ${escapeHtml(s.status)}">${escapeHtml(s.name)}</option>`
      )
      .join('')}
  </select>`;

/** Upload a world archive into the library (XHR for real progress). */
export function uploadWorldModal({ onDone } = {}) {
  const content = document.createElement('div');
  content.innerHTML = `
    <label class="label" for="wu-name">World name (optional)</label>
    <input class="input" id="wu-name" maxlength="120" data-w-name placeholder="Leave empty to name it after the file" autocomplete="off">
    <div class="label mt-3">Archive (.zip, .mcworld, .tar, .tar.gz)</div>
    <label class="btn w-full cursor-pointer justify-center">
      Choose Archive…
      <input type="file" data-w-file class="hidden" accept=".zip,.mcworld,.tar,.gz,.tgz">
    </label>
    <p class="help" data-w-filename>No file selected. The world root (the folder with level.dat) is found automatically, including Bukkit split-dimension folders.</p>
    <div class="mt-3 hidden" data-w-progress>
      <div class="meter"><div class="bg-grass-500" style="width:0%" data-w-bar></div></div>
      <p class="help mt-1" data-w-status>Uploading…</p>
    </div>`;

  const file = content.querySelector('[data-w-file]');
  const filename = content.querySelector('[data-w-filename]');
  file.addEventListener('change', () => {
    if (file.files[0]) fieldError(file, '');
    filename.textContent = file.files[0]
      ? `${file.files[0].name} (${fmtBytes(file.files[0].size)})`
      : 'No file selected.';
  });

  let busy = false;
  let activeXhr = null;
  openModal({
    title: 'Upload World to Library',
    content,
    submitOnEnter: true,
    // Closing the modal must actually cancel the transfer - a "cancelled"
    // upload used to keep running and reload the page when it finished.
    onClose: () => activeXhr?.abort(),
    actions: [
      { label: 'Cancel', kind: 'ghost' },
      {
        label: 'Upload World',
        kind: 'primary',
        busyLabel: 'Uploading…',
        onClick: () => {
          if (busy) return false;
          if (!file.files[0]) return refuse(file, 'Pick an archive first.');
          busy = true;
          content.querySelector('[data-w-progress]').classList.remove('hidden');
          const bar = content.querySelector('[data-w-bar]');
          const status = content.querySelector('[data-w-status]');

          const form = new FormData();
          form.append('file', file.files[0]);
          const name = content.querySelector('[data-w-name]').value.trim();
          if (name) form.append('name', name);

          return new Promise((resolve) => {
            const xhr = new XMLHttpRequest();
            activeXhr = xhr;
            xhr.addEventListener('abort', () => {
              busy = false;
              toast('Upload cancelled.', { kind: 'info' });
              resolve(false);
            });
            xhr.open('POST', '/api/worlds/upload');
            xhr.upload.addEventListener('progress', (e) => {
              if (!e.lengthComputable) return;
              const pct = Math.round((e.loaded / e.total) * 100);
              bar.style.width = `${pct}%`;
              status.textContent = pct < 100 ? `Uploading… ${pct}%` : 'Extracting and preparing the archive…';
            });
            xhr.addEventListener('load', () => {
              let data = {};
              try {
                data = JSON.parse(xhr.responseText);
              } catch {}
              if (xhr.status < 400 && data.ok) {
                copyDone(
                  `World "${data.world.name}" added to the library (${fmtBytes(data.world.size)}).`,
                  data.leftOut,
                  () => onDone?.(data.world)
                );
                resolve(undefined); // close modal
              } else {
                busy = false;
                content.querySelector('[data-w-progress]').classList.add('hidden');
                // What is wrong is wrong with the archive: say it there, and keep the dialog open.
                resolve(refuse(file, data.error || friendlyError(xhr.status, { action: 'upload that world' })));
              }
            });
            xhr.addEventListener('error', () => {
              busy = false;
              content.querySelector('[data-w-progress]').classList.add('hidden');
              toast('The upload could not be completed. Check your connection and try again.', { kind: 'error' });
              resolve(false);
            });
            xhr.send(form);
          });
        },
      },
    ],
  });
}

/** Extract a server's active world into the library. */
export function extractWorldModal({ serverId = null, onDone } = {}) {
  const content = document.createElement('div');
  content.innerHTML = `
    ${serverId ? '' : `<label class="label" for="wx-server">Server</label>${serverSelect('data-x-server', 'wx-server', 'Extract world from server')}`}
    <label class="label ${serverId ? '' : 'mt-3'}" for="wx-name">Name in the library (optional)</label>
    <input class="input" id="wx-name" maxlength="120" data-x-name placeholder="Leave empty to name it after the server" autocomplete="off">
    <p class="help">Takes a consistent snapshot, and is safe to run while the server is up. The panel briefly pauses world saving, flushes everything to disk, copies it, then resumes saving.</p>
    <div class="mt-3 hidden" data-x-progress><div class="meter meter-indeterminate"><div class="bg-grass-500" style="width:25%"></div></div></div>`;

  openModal({
    title: 'Save World to Library',
    content,
    submitOnEnter: true,
    actions: [
      { label: 'Cancel', kind: 'ghost' },
      {
        label: 'Save to Library',
        kind: 'primary',
        busyLabel: 'Saving…',
        onClick: async () => {
          const sid = serverId || content.querySelector('[data-x-server]').value;
          const progress = content.querySelector('[data-x-progress]');
          progress.classList.remove('hidden');
          const res = await postJSON('/api/worlds/extract', {
            serverId: sid,
            name: content.querySelector('[data-x-name]').value.trim() || undefined,
          });
          if (!res) {
            progress.classList.add('hidden');
            return false;
          }
          copyDone(`World saved to library: ${res.world.name} (${fmtBytes(res.world.size)}).`, res.leftOut, () =>
            onDone?.(res.world)
          );
        },
      },
    ],
  });
  enhanceAll(content);
}

/**
 * Install a library world into a server: mode picker (+ alongside name), then
 * the confirm-on-warnings round trip.
 */
export function installWorldModal(libId, libName, { serverId = null, onDone } = {}) {
  const content = document.createElement('div');
  content.innerHTML = `
    ${serverId ? '' : `<label class="label" for="wi-server">Target server</label>${serverSelect('data-i-server', 'wi-server', 'Install into server')}`}
    <label class="label ${serverId ? '' : 'mt-3'}" for="wi-mode">Install mode</label>
    <select class="input" id="wi-mode" data-i-mode data-label="Install mode">
      <option value="replace" data-desc="Server must be stopped. The current world is backed up first.">Replace Current World</option>
      <option value="alongside" data-desc="Adds it as another world folder. Switch to it later with Activate.">Install Alongside</option>
    </select>
    <div class="mt-3 hidden" data-i-namewrap>
      <label class="label" for="wi-name">New world folder name</label>
      <input class="input" id="wi-name" data-i-name value="${escapeHtml(libName.replace(/[\\/:*?"<>|]/g, '_').slice(0, 64))}" autocomplete="off">
    </div>
    <p class="help">Compatibility (server type and Minecraft version) is checked before anything is touched. Replace mode takes a safety backup automatically.</p>
    <div class="mt-3 hidden" data-i-progress><div class="meter meter-indeterminate"><div class="bg-grass-500" style="width:25%"></div></div></div>`;

  const mode = content.querySelector('[data-i-mode]');
  mode.addEventListener('change', () => {
    content.querySelector('[data-i-namewrap]').classList.toggle('hidden', mode.value !== 'alongside');
  });

  openModal({
    title: `Install "${libName}"`,
    content,
    submitOnEnter: true,
    actions: [
      { label: 'Cancel', kind: 'ghost' },
      {
        label: 'Install World',
        kind: 'primary',
        busyLabel: 'Installing…',
        onClick: async () => {
          const sid = serverId || content.querySelector('[data-i-server]').value;
          const name = content.querySelector('[data-i-name]');
          const body = { serverId: sid, mode: mode.value };
          if (mode.value === 'alongside') {
            body.newName = name.value.trim();
            if (!body.newName) return refuse(name, 'Give the new world a folder name.');
          }
          content.querySelector('[data-i-progress]').classList.remove('hidden');
          const done = await installWithConfirm(`/api/worlds/${libId}/install`, body, name, {
            world: libName,
            from: 'the library',
          });
          if (!done) {
            content.querySelector('[data-i-progress]').classList.add('hidden');
            return false;
          }
          toast(`World installed as "${done.installedAs}" (${fmtBytes(done.sizeBytes)}).`);
          if (onDone) onDone(done);
        },
      },
    ],
  });
  enhanceAll(content);
}

/**
 * POST an install/copy endpoint; on requiresConfirm ask once, about the world it replaces
 * and the warnings together, then retry. A folder name the target server refuses is marked
 * in `nameField`; `world` is what is installed and `from` where it comes from.
 */
export async function installWithConfirm(url, body, nameField, { world, from }) {
  const send = async (more) => {
    try {
      return await request('POST', url, { ...body, ...more }, 'install that world');
    } catch (err) {
      if (body.newName && [400, 409].includes(err.status)) refuse(nameField, err.message);
      else toast(err.message, { kind: 'error', timeout: 9000 });
      return null;
    }
  };
  let res = await send({ ask: true });
  if (!res) return null;
  if (res.requiresConfirm) {
    const { replaces, warnings } = res;
    const ok = await confirmDialog({
      ...(replaces
        ? {
            title: `Replace "${replaces.world}" on ${replaces.server}?`,
            message: `"${world}" from ${from} takes its place. The panel backs up ${replaces.server} first.${warnings.length ? ' It also found possible problems:' : ''}`,
            confirmLabel: 'Replace World',
          }
        : {
            title: `Install "${world}" anyway?`,
            message: 'The panel found possible problems with this install:',
            confirmLabel: 'Install Anyway',
          }),
      detail: warnings.join('\n\n'),
      danger: true,
    });
    if (!ok) return null;
    res = await send({ confirm: true });
    if (!res) return null;
  }
  return res;
}

// ---------------------------------------------------------------------------
// Page wiring (global library page only)

const page = document.querySelector('[data-worlds-page]');
if (page) {
  document.getElementById('world-upload')?.addEventListener('click', () => {
    uploadWorldModal({ onDone: () => setTimeout(() => location.reload(), 700) });
  });

  document.getElementById('world-extract')?.addEventListener('click', () => {
    if (!serverOptions().length) return toast('No servers yet. Create one first.', { kind: 'info' });
    extractWorldModal({ onDone: () => setTimeout(() => location.reload(), 700) });
  });

  document.getElementById('worlds-table')?.addEventListener('click', async (e) => {
    const row = e.target.closest('[data-world-row]');
    if (!row) return;
    const { id, name, size } = row.dataset;

    if (e.target.closest('[data-world-install]')) {
      if (!serverOptions().length) return toast('No servers yet. Create one first.', { kind: 'info' });
      installWorldModal(id, name, { onDone: () => setTimeout(() => location.reload(), 700) });
    } else if (e.target.closest('[data-world-rename]')) {
      renameLibraryWorld(id, name);
    } else if (e.target.closest('[data-world-delete]')) {
      const btn = e.target.closest('[data-world-delete]');
      const ok = await confirmDialog({
        title: `Delete "${name}" from the library?`,
        message: 'Removes this archive from the world library. Worlds already installed on servers are not touched.',
        detail: `${fmtBytes(size)} will be freed.`,
        confirmLabel: 'Delete',
        danger: true,
      });
      if (!ok) return;
      const restore = setBusy(btn);
      try {
        const data = await request('DELETE', `/api/worlds/${id}`, undefined, 'delete that world');
        toast(`"${name}" removed (${fmtBytes(data.freedBytes)} freed).`);
        row.remove();
        // The last one gone, the page says how to get one.
        if (!document.querySelector('[data-world-row]')) setTimeout(() => location.reload(), 700);
      } catch (err) {
        toast(err.message, { kind: 'error', timeout: 9000 });
      } finally {
        restore();
      }
    }
  });
}

function renameLibraryWorld(id, name) {
  askText({
    title: 'Rename World',
    label: 'Name',
    value: name,
    maxLength: 120,
    required: 'Give the world a name.',
    help: 'Only the name in the library. Worlds already installed on servers keep theirs.',
    submit: 'Rename',
    busy: 'Renaming…',
    run: async (next) => {
      await request('PATCH', `/api/worlds/${id}`, { name: next }, 'rename that world');
      location.reload();
    },
  });
}
