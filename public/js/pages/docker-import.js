// Bring in a server that already runs in Docker: pick a container, see what a
// copy takes over and what it can't, then copy with real progress and a cancel.
import { toast } from '../lib/toast.js';
import { friendlyError } from '../lib/errors.js';
import { confirmDialog } from '../lib/confirm.js';
import { fmtBytes } from '../lib/format.js';
import { runTask } from '../lib/progress.js';
import { checkFields, showErrors } from '../lib/forms.js';
import { withBusy } from '../lib/loading.js';

const $ = (id) => document.getElementById(id);
const API = '/api/docker-import';
let picked = null; // the container on screen
let size = null; // { bytes, problem } once measured

/** @returns the answer's data; throws an Error with a sentence to show */
async function api(path, body, action) {
  let res;
  try {
    res = await fetch(API + path, {
      method: body ? 'POST' : 'GET',
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body && JSON.stringify(body),
    });
  } catch {
    throw new Error(friendlyError(null, { action }));
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) throw new Error(data.error || friendlyError(res, { action }));
  return data;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function say(text, { retry = false } = {}) {
  $('di-status').hidden = !text;
  $('di-status').textContent = text || '';
  $('di-retry-row').hidden = !retry;
}

async function load() {
  $('di-detail').hidden = true;
  $('di-list').hidden = true;
  picked = null;
  say('Looking for servers…');
  try {
    const { containers, running, waiting } = await api('', null, 'look for servers');
    $('di-waiting').hidden = !waiting;
    if (waiting) {
      $('di-waiting-name').textContent = waiting.name;
      $('di-waiting-text').textContent = waiting.text;
    }
    $('di-running').hidden = !running;
    if (running) {
      $('di-running-text').textContent = `"${running.name}" is being copied right now.`;
      $('di-running-show').onclick = () => follow(() => running.taskId, running.name);
    }
    $('di-list').replaceChildren(...containers.map(card));
    $('di-list').hidden = !containers.length;
    say(
      containers.length
        ? ''
        : 'No other Minecraft server found. The panel looks for containers on this machine that run the itzg/minecraft-server image and that it did not make itself.',
      { retry: !containers.length }
    );
  } catch (err) {
    say(err.message, { retry: true });
  }
}

function card(c) {
  const box = el('div', 'card flex flex-col gap-3 p-4 sm:flex-row sm:items-center');
  const text = el('div', 'min-w-0 flex-1');
  const head = el('div', 'flex flex-wrap items-center gap-2');
  head.append(
    el('span', 'min-w-0 break-all font-semibold', c.name),
    el('span', c.running ? 'badge badge-ok' : 'badge', c.running ? 'Running' : 'Stopped')
  );
  const facts = [
    `${c.type} ${c.version}`,
    c.port && `port ${c.port}`,
    c.composeProject && `Compose: ${c.composeProject}`,
  ];
  text.append(head, el('p', 'mt-1 break-words text-xs text-ink-faint', facts.filter(Boolean).join(' · ')));
  const btn = el('button', 'btn btn-sm self-end sm:self-auto', 'See What Comes Along');
  btn.type = 'button';
  btn.setAttribute('aria-label', `See what comes along from ${c.name}`);
  btn.addEventListener('click', () =>
    withBusy(btn, 'Reading…', () => open(c.id)).catch((err) => toast(err.message, { kind: 'error', timeout: 9000 }))
  );
  box.append(text, btn);
  return box;
}

const bullets = (list, items) => list.replaceChildren(...items.map((t) => el('li', '', t)));

function fact(label, value) {
  const row = el('div', 'min-w-0');
  row.append(el('dt', 'text-xs text-ink-faint', label), el('dd', 'break-words font-medium', value));
  return row;
}

const startAgain = () => picked.running && document.querySelector('input[name="di-after"]:checked').value === 'start';

function showPorts({ reset }) {
  const ports = startAgain() ? picked.ports.other : picked.ports.keep;
  if (reset) $('di-port').value = ports.game;
  const more = ports.extras.map(({ hostPort, protocol, was }) => {
    const name = `${was} (${protocol.toUpperCase()})`;
    return hostPort === was ? `Port ${name} stays.` : `Port ${name} becomes ${hostPort}.`;
  });
  if (ports.bedrock) more.push(`Bedrock players use port ${ports.bedrock}.`);
  if (picked.originalPort && ports.game !== picked.originalPort) {
    more.unshift(`The original has port ${picked.originalPort}.`);
  }
  $('di-port-help').textContent = more.join(' ');
  $('di-restarts').hidden = !picked.startsByItself || startAgain();
}

async function open(id) {
  const { container: c } = await api(`/${id}`, null, 'read that container');
  picked = c;
  size = null;
  $('di-name').textContent = c.name;
  $('di-facts').replaceChildren(
    fact('State', c.running ? 'Running' : 'Stopped'),
    fact('Type and version', `${c.typeLabel} ${c.version}`),
    fact('Memory', `${c.memory.heapMb} MB for Minecraft, ${c.memory.containerMemoryMb} MB limit`),
    fact('CPU cores', c.memory.cpus ? String(c.memory.cpus) : 'No limit'),
    fact('Files', c.source || 'Not found'),
    fact('Image', c.image),
    ...(c.network ? [fact('Docker network', c.network)] : [])
  );
  const blocked = c.blockers.length > 0;
  $('di-blockers').hidden = !blocked;
  bullets($('di-blockers').querySelector('ul'), c.blockers);
  $('di-warnings').hidden = blocked || !c.warnings.length;
  bullets($('di-warnings').querySelector('ul'), c.warnings);
  bullets($('di-lost'), c.lost);
  $('di-lost-none').hidden = c.lost.length > 0;
  bullets($('di-changes'), c.changes);
  $('di-changes-card').hidden = !c.changes.length;
  $('di-settings-count').textContent = String(c.settings.length);
  $('di-settings-card').hidden = !c.settings.length;
  $('di-settings').replaceChildren(
    ...c.settings.map((s) => {
      const row = el('div', 'flex flex-col gap-0.5 py-2 sm:flex-row sm:gap-4');
      row.append(
        el('dt', `min-w-0 break-all sm:w-1/2 ${s.label ? '' : 'font-mono text-xs'}`, s.label || s.key),
        el(
          'dd',
          `min-w-0 break-all sm:w-1/2 ${s.value === null ? 'text-ink-faint' : 'font-medium'}`,
          s.value ?? 'Hidden'
        )
      );
      return row;
    })
  );
  $('di-form').hidden = blocked;
  $('di-list').hidden = true;
  $('di-detail').hidden = false;
  $('di-name').focus();
  window.scrollTo({ top: 0 });
  if (blocked) return;
  $('di-new-name').value = c.name;
  $('di-quota').value = String(c.diskQuotaGb);
  $('di-after').hidden = !c.running;
  document.querySelector('input[name="di-after"][value="stop"]').checked = true;
  showPorts({ reset: true });
  measure();
}

async function measure() {
  const { id } = picked;
  $('di-start').disabled = true;
  $('di-size-retry').hidden = true;
  $('di-size').className = 'mr-auto text-sm text-ink-soft';
  $('di-size').textContent = 'Measuring its files…';
  let text;
  let ok = false;
  try {
    const answer = await api(`/${id}/size`, null, "measure the server's files");
    if (picked?.id !== id) return; // another container is on screen by now
    size = answer;
    ok = !size.problem;
    text = size.problem || `${fmtBytes(size.bytes)} to copy, ${fmtBytes(size.free)} free on the disk.`;
    // A server that fills its quota on the first day would only be in the way.
    const roomyGb = Math.ceil((size.bytes * 1.25) / 1024 ** 3);
    if (Number($('di-quota').value) && Number($('di-quota').value) < roomyGb) $('di-quota').value = String(roomyGb);
  } catch (err) {
    if (picked?.id !== id) return;
    text = err.message;
  }
  $('di-size').textContent = text;
  if (!ok) $('di-size').className = 'mr-auto text-sm text-danger';
  $('di-size-retry').hidden = ok;
  $('di-start').disabled = !ok;
}

/** What to know about a finished copy: how the original is, and every name that was left out and why. */
function copyNotes({ originalNote, skipped }) {
  if (!originalNote && !skipped.length) return [];
  const box = el(
    'div',
    'max-h-60 space-y-2 overflow-y-auto break-words rounded-md border border-line bg-raised p-2.5 text-xs text-ink-soft'
  );
  if (originalNote) box.append(el('p', '', originalNote));
  if (skipped.length) box.append(el('p', 'font-semibold', 'Not copied:'));
  for (const { why, count, names } of skipped) {
    const more = count > names.length ? `, and ${count - names.length} more` : '';
    const group = el('div', '');
    group.append(el('p', '', `${why}:`), el('p', 'break-all font-mono', names.join(', ') + more));
    box.append(group);
  }
  return [box];
}

async function follow(start, name) {
  let result;
  try {
    result = await runTask({
      title: `Copying ${name}…`,
      start,
      cancel: { label: 'Cancel Copy', run: (taskId) => api('/cancel', { taskId }, 'cancel the copy') },
    });
  } catch (err) {
    if (!err.dismissed) toast(err.message, { kind: 'error', timeout: 15000 });
    load();
    return;
  }
  if (result.cancelled) {
    toast(result.message, { kind: 'info', timeout: 9000 });
    load();
    return;
  }
  const go = await confirmDialog({
    title: 'The copy is ready.',
    message: `"${result.name}" is in the panel now. It's stopped, so you can look at its settings before you start it.`,
    extra: copyNotes(result),
    confirmLabel: 'Open Server',
    cancelLabel: 'Stay Here',
  });
  if (go) location.href = `/servers/${result.serverId}`;
  else load();
}

$('di-detail').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('di-new-name').value = $('di-new-name').value.trim();
  if (!checkFields($('di-form'))) return;
  const quotaGb = Number($('di-quota').value);
  if (quotaGb && size.bytes > quotaGb * 1024 ** 3) {
    showErrors($('di-form'), {
      'di-quota': `The files take ${fmtBytes(size.bytes)}, which is more than this. Raise it, or enter 0.`,
    });
    return;
  }
  const c = picked;
  const again = startAgain();
  if (c.running) {
    const ok = await confirmDialog({
      title: 'Stop the original now?',
      message: `"${c.name}" is running. The panel stops it while its files are copied, and players on it are disconnected.`,
      detail: again
        ? 'It starts again as soon as the files are copied.'
        : 'It stays stopped afterwards. Nothing in it is changed or deleted.',
      confirmLabel: 'Stop and Copy',
    });
    if (!ok) return;
  }
  const name = $('di-new-name').value.trim();
  const body = {
    name,
    stopOriginal: c.running,
    startAgain: again,
    portGame: Number($('di-port').value),
    diskQuotaGb: quotaGb,
  };
  follow(() => api(`/${c.id}`, body, 'start the copy'), name);
});
document
  .querySelectorAll('input[name="di-after"]')
  .forEach((r) => r.addEventListener('change', () => showPorts({ reset: true })));
// An original the last copy could not start again.
const wait = (id, path, action, done) =>
  $(id).addEventListener('click', (e) =>
    withBusy(e.currentTarget, 'Working…', async () => {
      const answer = await api(path, {}, action);
      $('di-waiting').hidden = done(answer);
    }).catch((err) => toast(err.message, { kind: 'error', timeout: 9000 }))
  );
wait('di-waiting-start', '/waiting/start', 'start that container', ({ original, note }) => {
  const settled = original === 'runs' || original === 'gone';
  toast(note, { kind: original === 'runs' ? 'success' : 'error', timeout: 9000 });
  return settled;
});
wait('di-waiting-leave', '/waiting/leave', 'leave that container stopped', () => {
  toast('It stays stopped, and the panel no longer tries to start it.', { kind: 'info' });
  return true;
});
$('di-size-retry').addEventListener('click', measure);
$('di-back').addEventListener('click', load);
$('di-retry').addEventListener('click', load);
load();
