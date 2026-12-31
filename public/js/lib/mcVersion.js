// Change Version on the Overview: move a server to another Minecraft version,
// or to LATEST and back (#132). Three steps: pick a version, let the panel look
// at what that means for this server, then confirm with those facts on screen.
//
//   GET  /api/servers/:id/mcversion/options → { flavor, setting, installed,
//     world, locked, unchecked, choices: [{ value, current, disabled, note, early, installs }] }
//   POST /api/servers/:id/mcversion/check   → { taskId }: what the move means
//   POST /api/servers/:id/mcversion/upgrade → { taskId }: backup, version, rebuild

import { toast } from './toast.js';
import { friendlyError } from './errors.js';
import { runTask } from './progress.js';
import { openModal } from './modal.js';
import { escapeHtml } from './format.js';

const LOAD = { action: 'load the Minecraft versions' };
const NAMES_SHOWN = 12;

/** Open the picker and carry the choice through. Reloads the page once it is done. */
export async function changeMinecraftVersion({ serverId, serverName }) {
  const api = `/api/servers/${encodeURIComponent(serverId)}/mcversion`;
  const list = await loadChoices(api);
  if (!list) return;
  if (list.locked) {
    toast(list.locked, { kind: 'info', timeout: 9000 });
    return;
  }
  const target = await pickVersion(list);
  if (!target) return;
  try {
    const plan = await runTask({
      title: `Checking ${target}…`,
      start: async () => (await postJSON(`${api}/check`, { targetVersion: target })).taskId,
    });
    if (!(await confirmMove(serverName, plan))) return;
    const result = await runTask({
      title: `Changing the Minecraft version of ${serverName}…`,
      // Everything `force` goes past (an early build, mods without a build) was
      // on screen in the confirmation just now.
      start: async () => (await postJSON(`${api}/upgrade`, { targetVersion: target, force: true })).taskId,
    });
    toast(doneMessage(result));
    setTimeout(() => location.reload(), 1200);
  } catch (err) {
    if (err.dismissed) return; // progress hidden - the task tray takes over
    toast(err.message || 'The version could not be changed. Please try again.', { kind: 'error', timeout: 12000 });
  }
}

function doneMessage(result) {
  const parts = [`Minecraft version changed: ${result.from} → ${result.to}.`];
  if (result.installsOnStart) parts.push('The server installs it when you start it.');
  if (result.javaReset) parts.push('Java is back on automatic.');
  return parts.join(' ');
}

async function loadChoices(api) {
  const loading = openModal({
    title: 'Loading Minecraft versions…',
    size: 'sm',
    content: '<p class="text-sm text-ink-faint">Asking which versions this server can run…</p>',
  });
  try {
    const res = await fetch(`${api}/options`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || friendlyError(res, LOAD));
    return data;
  } catch (err) {
    toast(err.message || friendlyError(null, LOAD), { kind: 'error', timeout: 9000 });
    return null;
  } finally {
    loading.close();
  }
}

/** The picker. Resolves with the chosen value, or null. */
function pickVersion(list) {
  return new Promise((resolve) => {
    let chosen = null;
    const content = document.createElement('div');
    content.className = 'space-y-4 text-sm';
    const now = list.installed
      ? `<p>Installed now: <b>${escapeHtml(list.flavor)} ${escapeHtml(list.installed)}</b>. The server is set to <b>${escapeHtml(list.setting)}</b>.</p>`
      : `<p>Nothing is installed yet. The server is set to <b>${escapeHtml(list.setting)}</b>.</p>`;
    content.innerHTML = `
      ${now}
      <div>
        <label class="label" for="mv-version">New version</label>
        <select class="input" id="mv-version"><option value="">Choose a Version…</option></select>
      </div>
      ${list.unchecked ? `<p class="notice notice-warn text-xs">The panel can't look up which versions ${escapeHtml(list.flavor)} has builds for right now. Check that yours exists before you change to it.</p>` : ''}
      <p class="text-xs text-ink-faint">${
        list.world
          ? `A backup is taken first. Versions older than this world (${escapeHtml(list.world)}) can't be picked, because Minecraft can't open a world on an older version.`
          : 'This server has no world yet, so any version can be picked.'
      }</p>`;
    const sel = content.querySelector('#mv-version');
    for (const c of list.choices) {
      const opt = document.createElement('option');
      opt.value = c.value;
      opt.textContent = c.early ? `${c.value} (${c.early})` : c.value;
      if (c.note) opt.dataset.desc = c.note;
      opt.disabled = c.disabled;
      sel.appendChild(opt);
    }
    openModal({
      title: 'Change Minecraft Version',
      content,
      onClose: () => resolve(chosen),
      actions: [
        { label: 'Cancel', kind: 'ghost' },
        {
          label: 'Continue',
          kind: 'primary',
          onClick: () => {
            if (!sel.value) {
              toast('Choose a version first.', { kind: 'warn' });
              return false;
            }
            chosen = sel.value;
          },
        },
      ],
    });
  });
}

const count = (n, kind) => `${n} ${kind}${n === 1 ? '' : 's'}`;

/** Up to a dozen names, and how many more there are. */
function nameList(names) {
  const rest = names.length - NAMES_SHOWN;
  return names.slice(0, NAMES_SHOWN).join(', ') + (rest > 0 ? ` and ${rest} more` : '');
}

/** What the move means, as [tone, text] lines. Warnings first. */
function facts(plan) {
  const { content, version, flavor } = plan;
  const warn = [];
  const info = [];
  const follows = plan.target === 'LATEST' || plan.target === 'SNAPSHOT';
  if (plan.early) {
    warn.push(
      `${flavor} only has ${plan.early} builds for ${version}. They are for trying out: expect bugs, and keep the backup.`
    );
  }
  if (plan.followsEarly) {
    warn.push(`${plan.target} installs ${version} right now, and ${flavor} only has early builds for it so far.`);
  }
  if (plan.unsure) {
    warn.push(
      `The panel can't tell whether ${version || plan.target} is older than this world. Minecraft can't open a world on an older version, so keep the backup.`
    );
  }
  if (plan.newerWorlds.length) {
    const worlds = plan.newerWorlds.map((w) => `${w.name} (${w.version})`);
    warn.push(
      `${count(worlds.length, 'other world')} on this server ${worlds.length === 1 ? 'was' : 'were'} last saved on a newer version, and can't be opened on ${version}: ${nameList(worlds)}.`
    );
  }
  if (plan.unchecked) {
    warn.push(
      `The panel couldn't check whether ${flavor} has a build for ${version}. Without one, the server won't start.`
    );
  }
  if (content && content.missing.length) {
    warn.push(
      content.kind === 'plugin'
        ? `${count(content.missing.length, 'plugin')} ${content.missing.length === 1 ? "doesn't" : "don't"} list ${version} yet, and may or may not work: ${nameList(content.missing)}.`
        : `${count(content.missing.length, 'mod')} ${content.missing.length === 1 ? 'has' : 'have'} no build for ${version}, and can keep the server from starting: ${nameList(content.missing)}.`
    );
  }
  if (content && content.unknown.length) {
    warn.push(
      `${count(content.unknown.length, content.kind)} couldn't be checked, so look ${content.unknown.length === 1 ? 'it' : 'them'} up yourself: ${nameList(content.unknown)}.`
    );
  }
  if (plan.convertsWorld) {
    info.push(`The world is converted to ${version} when the server starts, and can't go back. Only the backup can.`);
  }
  if (content && content.total && !content.missing.length && !content.unknown.length) {
    info.push(
      content.total === 1
        ? `The installed ${content.kind} has a build for ${version}. The files stay as they are, so update it after the change.`
        : `All ${content.total} ${content.kind}s have a build for ${version}. The files stay as they are, so update them after the change.`
    );
  }
  if (follows) {
    info.push(`On ${plan.target}, the server installs newer Minecraft versions by itself whenever it starts.`);
  } else if (plan.sameGame) {
    info.push(`The server stays on ${version} from now on, also when a newer version comes out.`);
  }
  if (plan.clearedChannel) {
    info.push(
      `${flavor}'s early builds are switched off. With them, ${plan.target} could go back to an older version by itself.`
    );
  }
  if (plan.clearedPins.length) {
    info.push(
      `The pinned build ${plan.clearedPins.join(', ')} is cleared, because it was made for the old Minecraft version.`
    );
  }
  if (plan.javaReset) {
    info.push(`The Java you picked (${plan.javaReset}) is too old for ${version}, so Java goes back to automatic.`);
  }
  return { warn, info };
}

function confirmMove(serverName, plan) {
  return new Promise((resolve) => {
    const { warn, info } = facts(plan);
    const label = plan.version && plan.version !== plan.target ? `${plan.target} (${plan.version})` : plan.target;
    const from = plan.from || plan.setting;
    const content = document.createElement('div');
    content.className = 'space-y-3 text-sm';
    const lead = document.createElement('p');
    lead.textContent = `${serverName} moves from ${from} to ${label}. A backup is taken first, then the server is rebuilt. If it is running, it is offline for a few minutes.`;
    content.append(lead);
    for (const text of warn) {
      const p = document.createElement('p');
      p.className = 'notice notice-warn text-xs break-words';
      p.textContent = text;
      content.append(p);
    }
    if (info.length) {
      const ul = document.createElement('ul');
      ul.className = 'list-disc space-y-1 pl-4 text-xs text-ink-soft';
      for (const text of info) {
        const li = document.createElement('li');
        li.textContent = text;
        ul.append(li);
      }
      content.append(ul);
    }
    let answer = false;
    openModal({
      title: `Change to ${label}?`,
      content,
      onClose: () => resolve(answer),
      actions: [
        { label: 'Cancel', kind: 'ghost' },
        {
          label: warn.length ? 'Change Anyway' : 'Back Up and Change',
          kind: warn.length ? 'danger' : 'primary',
          onClick: () => {
            answer = true;
          },
        },
      ],
    });
  });
}

async function postJSON(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || friendlyError(res, { action: 'change the Minecraft version' }));
  }
  return data;
}
