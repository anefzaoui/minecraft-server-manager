// Before a pack update: the files somebody changed on the server, and whether the
// new version changes them too. Theirs stay unless they pick the pack's.
//
//   GET  /api/servers/:id/pack/kept-files          → { supported, reason, files: [{ path, missing }] }
//   POST /api/servers/:id/pack/kept-files/compare  → { taskId } → { compared, reason, files: [{ path, change }] }

import { friendlyError } from './errors.js';
import { runTask } from './progress.js';
import { openModal } from './modal.js';

const CHANGES = {
  changed: 'The new version changes this file.',
  added: 'The new version brings this file too.',
  removed: 'The new version no longer has this file. Picking the pack deletes yours.',
};

async function request(url, body) {
  const res = await fetch(
    url,
    body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) throw new Error(data.error || friendlyError(res, { action: 'check the files you changed' }));
  return data;
}

/**
 * Ask about the changed files, if there is anything to ask.
 * @returns {Promise<{ usePackFiles: string[], note: string } | null>}  null: the person cancelled.
 *   note goes into the dialog that confirms the update.
 */
export async function askAboutKeptFiles({ serverId, versionId, versionName }) {
  const base = `/api/servers/${encodeURIComponent(serverId)}/pack/kept-files`;
  const kept = await request(base);
  if (!kept.supported) return { usePackFiles: [], note: kept.reason || '' };
  if (!kept.files.some((f) => !f.missing)) return { usePackFiles: [], note: '' };

  let result;
  try {
    result = await runTask({
      title: 'Checking the files you changed…',
      start: async () => (await request(`${base}/compare`, { versionId })).taskId,
    });
  } catch (err) {
    if (err.dismissed) return null;
    result = { compared: false, reason: err.message, files: kept.files.filter((f) => !f.missing) };
  }
  if (!result.compared) {
    // Without the pack's files there is nothing to offer instead of theirs.
    return {
      usePackFiles: [],
      note: `The files you changed stay as they are. The panel can't tell which of them the new version changes. ${result.reason || ''}`.trim(),
    };
  }
  const asked = result.files.filter((f) => CHANGES[f.change]);
  if (!asked.length) {
    return { usePackFiles: [], note: 'The files you changed stay as they are. The new version changes none of them.' };
  }
  return choose({ asked, versionName });
}

function choose({ asked, versionName }) {
  return new Promise((resolve) => {
    const content = document.createElement('div');
    content.className = 'space-y-3 text-sm';
    const intro = document.createElement('p');
    intro.textContent = `You changed ${asked.length === 1 ? 'a file' : `${asked.length} files`} that ${versionName} changes too. Yours ${asked.length === 1 ? 'stays' : 'stay'} unless you pick the pack's.`;
    content.appendChild(intro);
    const list = document.createElement('div');
    list.className = 'max-h-80 divide-y divide-line overflow-y-auto rounded-md border border-line bg-raised';
    asked.forEach((file, i) => {
      const row = document.createElement('div');
      row.className = 'space-y-2 p-3';
      row.setAttribute('role', 'radiogroup');
      row.setAttribute('aria-label', file.path);
      row.dataset.keptPath = file.path;
      row.innerHTML = `
        <p class="break-all font-mono text-xs" data-role="path"></p>
        <p class="text-xs text-ink-faint" data-role="change"></p>
        <div class="flex flex-wrap gap-x-5 gap-y-2">
          <label class="flex items-center gap-2"><input type="radio" class="msm-radio shrink-0" name="kept-${i}" value="mine" checked> Keep Mine</label>
          <label class="flex items-center gap-2"><input type="radio" class="msm-radio shrink-0" name="kept-${i}" value="pack"> Use the Pack's</label>
        </div>`;
      row.querySelector('[data-role="path"]').textContent = file.path;
      row.querySelector('[data-role="change"]').textContent = CHANGES[file.change];
      list.appendChild(row);
    });
    content.appendChild(list);
    const help = document.createElement('p');
    help.className = 'text-xs text-ink-faint';
    help.textContent = 'The backup before the update has your version of every file.';
    content.appendChild(help);

    let picked = null;
    openModal({
      title: 'Files You Changed',
      content,
      onClose: () => resolve(picked),
      actions: [
        { label: 'Cancel', kind: 'ghost' },
        {
          label: 'Continue',
          kind: 'primary',
          onClick: () => {
            const usePackFiles = [...list.querySelectorAll('[data-kept-path]')]
              .filter((row) => row.querySelector('input:checked').value === 'pack')
              .map((row) => row.dataset.keptPath);
            const n = usePackFiles.length;
            picked = {
              usePackFiles,
              note: n
                ? `${n === 1 ? '1 file takes' : `${n} files take`} the pack's version. Your other changed files stay.`
                : 'The files you changed stay as they are.',
            };
          },
        },
      ],
    });
  });
}
