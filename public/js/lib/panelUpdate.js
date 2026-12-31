// The panel's own version, on the Settings page: which ones there are, updating to one or
// going back, and what the page does while the panel is replaced underneath it.
//
// The server decides what each version offers (src/services/selfUpdate/index.js, choice());
// this only shows it.

import { toast } from './toast.js';
import { friendlyError } from './errors.js';
import { openModal } from './modal.js';
import { confirmDialog } from './confirm.js';
import { withBusy } from './loading.js';
import { runTask } from './progress.js';
import { enhanceAll } from './select.js';
import { escapeHtml } from './format.js';
import { formatDateTime } from './datetime.js';
import { readAnswer } from './panelUpdateStatus.js';

const API = '/api/settings/panel-update';
const POLL_MS = 2000;
// The panel gives a new version five minutes, then brings the old one back.
const OVERDUE_MS = 8 * 60_000;
const FOLLOW_TIMES = 600; // twenty minutes

async function api(path, { action, ...options } = {}) {
  let res;
  try {
    res = await fetch(API + path, {
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      ...options,
    });
  } catch (err) {
    throw Object.assign(new Error(friendlyError(err, { action }), { cause: err }), { unanswered: true });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) throw new Error(data.error || friendlyError(res, { action }));
  return data;
}

const optionLabel = (r) => {
  if (r.relation === 'installed') return `${r.version} (Installed)`;
  if (r.isNewest) return `${r.version} (Newest)`;
  return r.relation === 'older' ? `${r.version} (Older)` : r.version;
};

/** A box with lines to paste into a terminal. */
function commandBlock(lines) {
  const text = lines.join('\n');
  return `
    <div class="mt-2 flex flex-col gap-2 sm:flex-row sm:items-start">
      <pre class="console min-w-0 flex-1 overflow-x-auto whitespace-pre-wrap break-words text-xs">${escapeHtml(text)}</pre>
      <button class="btn btn-sm shrink-0" type="button" data-copy="${escapeHtml(text)}">Copy</button>
    </div>`;
}

function detailHtml(r, docsUrl) {
  const why = r.why ? `<p class="text-sm text-ink-soft">${escapeHtml(r.why)}</p>` : '';
  switch (r.action) {
    case 'update':
      return `<button class="btn btn-primary w-full sm:w-auto" type="button" data-version-go>Update to ${escapeHtml(r.version)}</button>`;
    case 'back':
      return `
        <p class="text-sm text-ink-soft">This version is older than the one you run. Going back also puts back the panel snapshot from ${escapeHtml(formatDateTime(r.snapshot.createdAt))}.</p>
        <button class="btn mt-2 w-full sm:w-auto" type="button" data-version-go>Go Back to ${escapeHtml(r.version)}</button>`;
    case 'command': {
      const { before, lines, after } = r.command;
      return `${why}
        <p class="mt-2 text-sm">${escapeHtml(before || "Run this on the panel's machine:")}</p>
        ${commandBlock(lines)}
        ${after ? `<p class="mt-2 text-sm">${escapeHtml(after)}</p>` : ''}`;
    }
    case 'by-hand':
      return `${why}<p class="mt-1 text-sm">The docs explain <a class="text-link hover:underline" href="${escapeHtml(docsUrl)}" target="_blank" rel="noopener noreferrer">how to go back by hand</a>.</p>`;
    default:
      return r.relation === 'installed' ? '<p class="text-sm text-ink-soft">This is the version you run.</p>' : why;
  }
}

function render(out, { update, releases, docsUrl }) {
  if (!releases.length) {
    out.innerHTML = `<p class="help">${escapeHtml(update.error ? 'GitHub did not answer, so the list of versions is not available right now. Try again in a few minutes.' : 'There are no released versions yet.')}</p>`;
    return;
  }
  const newest = releases[0];
  const headline = update.isNewer
    ? `Version ${newest.version} is out. You run ${update.current}.`
    : `You run the newest version (${update.current}).`;
  out.innerHTML = `
    <p class="text-sm font-medium" role="status">${escapeHtml(headline)}</p>
    <label class="label mt-3" for="msm-version">Version</label>
    <div class="flex flex-col gap-2 sm:flex-row sm:items-center">
      <div class="min-w-0 flex-1"><select class="input" id="msm-version" data-label="Version">
        ${releases.map((r, i) => `<option value="${i}">${escapeHtml(optionLabel(r))}</option>`).join('')}
      </select></div>
      <a class="btn btn-ghost shrink-0" data-version-notes target="_blank" rel="noopener noreferrer">Release Notes</a>
    </div>
    <div class="mt-3" data-version-detail></div>`;

  const select = out.querySelector('#msm-version');
  const chosen = () => releases[Number(select.value)];
  const show = () => {
    out.querySelector('[data-version-notes]').href = chosen().notesUrl;
    out.querySelector('[data-version-detail]').innerHTML = detailHtml(chosen(), docsUrl);
  };
  select.addEventListener('change', show);
  out.onclick = (e) => {
    if (e.target.closest('[data-version-go]')) change(chosen(), update.current);
  };
  enhanceAll(out);
  show();
}

/** The servers whose record goes back to an older Minecraft version than their world. */
function olderRecords(servers = []) {
  if (!servers.length) return '';
  const names = servers.map((s) => `${s.name} (${s.then} then, ${s.now} now)`).join(', ');
  return `These servers have a newer Minecraft version now than in that snapshot: ${names}. Afterwards, set each one to the newer version again before you change or rebuild it, or its world can be damaged.`;
}

/** @param {string} text */
function paragraph(text, className = '') {
  const p = document.createElement('p');
  p.className = className;
  p.textContent = text;
  return p;
}

function ask(release, current) {
  if (release.action === 'back') {
    const warning = olderRecords(release.servers);
    return confirmDialog({
      title: `Go back to version ${release.version}?`,
      message: `An older version can't read the database of ${current}, so the panel also goes back to its snapshot from ${formatDateTime(release.snapshot.createdAt)}. What it recorded since then is lost: accounts, settings, schedules, and history.`,
      extra: [
        paragraph(
          'Worlds and running servers stay as they are, but the panel has each server down as it was then: its Minecraft version, modpack, ports, and memory. Servers you created since then are not listed, and their files stay.'
        ),
        paragraph(
          'Everybody is signed out and uses the password they had then. Accounts you deleted and API keys you cancelled since then work again.'
        ),
        paragraph("If the older version doesn't start, this one comes back by itself."),
        ...(warning ? [paragraph(warning, 'notice notice-warn')] : []),
        ...(release.note ? [paragraph(release.note, 'text-xs text-ink-soft')] : []),
      ],
      confirmLabel: 'Go Back',
      danger: true,
    });
  }
  return confirmDialog({
    title: `Update the panel to version ${release.version}?`,
    message:
      "The panel downloads the new version, saves a snapshot of its database, and restarts. It is away for a minute or two. Your Minecraft servers keep running. If the new version doesn't start, this one comes back by itself.",
    detail: release.note || '',
    confirmLabel: 'Update',
  });
}

async function change(release, current) {
  if (!(await ask(release, current))) return;
  const back = release.action === 'back';
  let accepted = false;
  try {
    const { rescue } = await runTask({
      title: back ? `Going back to version ${release.version}…` : `Updating to version ${release.version}…`,
      start: async () => {
        const started = await api('', {
          method: 'POST',
          body: JSON.stringify({ version: release.version, snapshot: back ? release.snapshot.file : null }),
          action: 'start the update',
        });
        accepted = true;
        return started;
      },
    });
    waitForPanel(release.version, current, rescue);
  } catch (err) {
    if (err.dismissed) return followQuietly();
    // Once it is under way, an error can just mean that the panel was replaced: the new one
    // doesn't know the task. Only the panel itself can say that nothing came of it.
    const underWay = accepted || err.unanswered;
    if (underWay && !readAnswer(await look(), { version: release.version, current }).stopped) {
      return waitForPanel(release.version, current);
    }
    toast(err.message, { kind: 'error', timeout: 12000 });
  }
}

/** Closed the progress window: still come back to the page once the panel has changed. */
async function followQuietly() {
  for (let i = 0; i < FOLLOW_TIMES; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    const now = await look();
    if (now === 'other') return location.reload();
    if (now && now.result) return location.reload();
  }
}

/**
 * The panel's own answer; null while there is none; 'other' when something answers that
 * doesn't know this address or this session (an older version, or a database from before).
 */
async function look() {
  try {
    const res = await fetch(`${API}/status`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(5000),
    });
    if (res.status >= 500) return null; // a reverse proxy, saying the panel is away
    const data = await res.json().catch(() => null);
    return res.ok && data && data.ok ? data : 'other';
  } catch {
    return null;
  }
}

/** @param {string[]} [rescue] the commands for when it doesn't come back; else the panel says them */
function waitForPanel(version, current, rescue) {
  const content = document.createElement('div');
  content.className = 'space-y-3 text-sm';
  content.innerHTML = `
    <p class="font-medium" role="status" data-now>The panel is restarting…</p>
    <div class="meter"><div class="animate-pulse bg-grass-500" style="width:100%"></div></div>
    <p class="text-xs text-ink-faint" data-hint>Keep this page open. It loads again by itself when the panel is back, usually within two minutes.</p>
    <div class="hidden" data-overdue>
      <p>The panel should be back by now. Run this on its machine to start the version you had:</p>
      <div data-rescue></div>
    </div>`;
  const showRescue = (lines) => {
    content.querySelector('[data-rescue]').innerHTML = commandBlock(lines);
  };
  // With the usual container name, in case the panel never gets to say its own.
  showRescue(rescue || ['docker stop minecraft-server-manager-new', 'docker start minecraft-server-manager']);
  const modal = openModal({ title: 'Restarting the panel…', content, size: 'md' });
  const say = (text) => {
    const line = content.querySelector('[data-now]');
    if (line.textContent !== text) line.textContent = text;
  };

  const startedAt = Date.now();
  let wasAway = false;
  let odd = 0;
  const tick = async () => {
    const now = await look();
    odd = now === 'other' ? odd + 1 : 0;
    const next = readAnswer(now, { version, current, wasAway, odd });
    if (now === null) wasAway = true;
    if (next.reload) return location.reload();
    if (next.stopped) {
      modal.close();
      return toast(`The panel stays on version ${current}. Activity says why.`, { kind: 'error', timeout: 12000 });
    }
    if (next.say) say(next.say);
    if (!rescue && now?.update?.rescue) showRescue(now.update.rescue);
    if (Date.now() - startedAt > OVERDUE_MS) {
      content.querySelector('[data-overdue]').classList.remove('hidden');
      content.querySelector('[data-hint]').classList.add('hidden');
    }
    setTimeout(tick, POLL_MS);
  };
  tick();
}

export function initPanelUpdate() {
  const button = document.getElementById('msm-update-btn');
  const out = document.getElementById('msm-update-out');
  if (!button || !out) return;

  button.addEventListener('click', () =>
    withBusy(button, 'Checking…', async () => {
      try {
        render(out, await api('?refresh=1', { action: 'check for a panel update' }));
      } catch (err) {
        toast(err.message, { kind: 'error', timeout: 8000 });
      }
    })
  );

  const result = document.getElementById('msm-update-result');
  result?.querySelector('[data-dismiss]').addEventListener('click', async () => {
    try {
      await api('/result', { method: 'DELETE', action: 'hide that message' });
      result.remove();
    } catch (err) {
      toast(err.message, { kind: 'error' });
    }
  });
}
