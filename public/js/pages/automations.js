// Automations tab: "when this happens, do that". Ready-made examples open the
// same short form as an empty start; the server checks everything again.
import { enhanceCards } from '../lib/cardList.js';
import { fieldError } from '../lib/forms.js';
import { toast } from '../lib/toast.js';
import { friendlyError } from '../lib/errors.js';
import { openModal } from '../lib/modal.js';
import { confirmDialog } from '../lib/confirm.js';
import { runTask } from '../lib/progress.js';
import { withBusy } from '../lib/loading.js';
import { enhanceAll } from '../lib/select.js';
import { PLAYER_NAME_RE } from '../lib/playerName.js';
import { escapeHtml as esc } from '../lib/format.js';

const root = document.querySelector('[data-automations-root]');
if (root) init(root);

function init(root) {
  const { serverId, serverName } = root.dataset;
  enhanceCards(root.querySelector('[data-cards]'));
  const read = (id) => JSON.parse(document.getElementById(id).textContent);
  const automations = read('automations-data');
  const form = read('automations-form');
  const eventOf = (key) => form.events.find((e) => e.key === key);
  const actionOf = (key) => form.actions.find((a) => a.key === key);
  const found = (el) => automations.find((a) => a.id === el.closest('[data-am-row]').dataset.id);

  async function api(method, path, body, action) {
    let res;
    try {
      res = await fetch(`/api/servers/${serverId}/automations${path}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (err) {
      throw new Error(friendlyError(err, { action }), { cause: err });
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || friendlyError(res, { action }));
    return data;
  }

  const fail = (err) => toast(err.message, { kind: 'error' });
  function refresh(message) {
    toast(message);
    setTimeout(() => location.reload(), 700);
  }

  // -------------------------------------------------------------- the form
  /** @param {object} start what to fill in @param {string | null} id the automation to change, or null for a new one */
  function openForm(start, id = null) {
    const content = document.createElement('div');
    content.className = 'space-y-4 text-sm';
    const options = (list, selected) =>
      list.map((o) => `<option value="${esc(o.key)}"${o.key === selected ? ' selected' : ''}>${esc(o.label)}</option>`);
    content.innerHTML = `
      <div>
        <label class="label" for="am-event">When</label>
        <select class="input" id="am-event" data-label="When">${options(form.events, start.event).join('')}</select>
      </div>
      <div data-am-option></div>
      <div>
        <label class="label" for="am-action">Do This</label>
        <div data-am-actions></div>
        <p class="help text-warn" data-am-missing hidden></p>
      </div>
      <div data-am-input></div>
      <p class="notice notice-danger" data-am-error role="alert" hidden></p>`;
    const at = (name) => content.querySelector(`[data-am-${name}]`);
    const eventSelect = content.querySelector('#am-event');
    // Kept while someone looks through the choices, so nothing typed is lost.
    const typed = { text: start.text || '', command: start.command || '', minutes: start.minutes, gb: start.gb };

    function drawOption() {
      const { option } = eventOf(eventSelect.value);
      if (!option) return at('option').replaceChildren();
      const unit = (n) =>
        option.key === 'gb' ? `Less than ${n} GB` : n === 60 ? '1 Hour' : `${n} Minute${n === 1 ? '' : 's'}`;
      const chosen = typed[option.key] ?? option.fallback;
      at('option').innerHTML = `
        <label class="label" for="am-choice">${esc(option.label)}</label>
        <select class="input" id="am-choice" data-label="${esc(option.label)}">${options(
          option.choices.map((n) => ({ key: String(n), label: unit(n) })),
          String(chosen)
        ).join('')}</select>`;
      at('option')
        .querySelector('select')
        .addEventListener('change', (e) => (typed[option.key] = Number(e.target.value)));
      enhanceAll(at('option'));
    }

    function drawActions(wanted) {
      const allowed = eventOf(eventSelect.value).actions.map((a) => actionOf(a.key));
      const usable = allowed.find((a) => !a.missing.length) || allowed[0];
      const chosen = allowed.some((a) => a.key === wanted) ? wanted : usable.key;
      at('actions').innerHTML =
        `<select class="input" id="am-action" data-label="Do This">${options(allowed, chosen).join('')}</select>`;
      at('actions').querySelector('select').addEventListener('change', drawInput);
      enhanceAll(at('actions'));
      drawInput();
    }

    function drawInput() {
      const event = eventOf(eventSelect.value);
      const action = actionOf(content.querySelector('#am-action').value);
      const missing = at('missing');
      missing.hidden = !action.missing.length;
      missing.textContent = `You need the ${action.missing.join(' and ')} permission on this server for this.`;
      const box = at('input');
      if (!action.input) {
        box.innerHTML = `<p class="help">${
          action.key === 'backup'
            ? 'At most one every 30 minutes, and none when nothing changed since the last backup.'
            : 'At most once every 6 hours, and never while someone is online.'
        }</p>`;
        return;
      }
      const isCommand = action.input === 'command';
      const names = event.actions.find((a) => a.key === action.key).placeholders;
      const chips = names.map((name) => form.placeholders.find((p) => p.key === name));
      box.innerHTML = `
        <label class="label" for="am-text">${isCommand ? 'Console Command' : 'Message'}</label>
        <input class="input${isCommand ? ' font-mono' : ''}" id="am-text" autocomplete="off" spellcheck="${!isCommand}"
          maxlength="${isCommand ? 200 : 256}" placeholder="${isCommand ? 'give {player} minecraft:bread 16' : 'Welcome!'}">
        ${
          chips.length
            ? `<div class="mt-2 flex flex-wrap items-center gap-1.5"><span class="text-xs text-ink-faint">Fill in:</span>${chips
                .map((c) => `<button type="button" class="chip" data-insert="{${esc(c.key)}}">${esc(c.label)}</button>`)
                .join('')}</div>`
            : ''
        }
        <p class="help break-words" data-am-preview></p>
        ${
          action.key === 'notify' && !form.discordReady
            ? `<p class="help text-warn">Discord is not set up for this server yet, so nothing would be sent. <a class="underline" href="/servers/${esc(serverId)}/discord">Set it up on the Discord tab.</a></p>`
            : ''
        }`;
      const input = box.querySelector('input');
      const key = isCommand ? 'command' : 'text';
      input.value = typed[key];
      const preview = () => {
        typed[key] = input.value;
        const filled = chips.reduce((text, c) => text.replaceAll(`{${c.key}}`, c.sample), input.value);
        box.querySelector('[data-am-preview]').textContent =
          filled && filled !== input.value ? `For example: ${filled}` : '';
      };
      input.addEventListener('input', preview);
      for (const chip of box.querySelectorAll('[data-insert]')) {
        chip.addEventListener('click', () => {
          input.setRangeText(chip.dataset.insert, input.selectionStart, input.selectionEnd, 'end');
          input.focus();
          preview();
        });
      }
      preview();
    }

    drawOption();
    drawActions(start.action);
    eventSelect.addEventListener('change', () => {
      drawOption();
      drawActions(content.querySelector('#am-action').value);
    });
    enhanceAll(content);

    openModal({
      title: id ? 'Edit Automation' : 'Add Automation',
      content,
      submitOnEnter: true,
      actions: [
        { label: 'Cancel', kind: 'ghost' },
        {
          label: id ? 'Save Changes' : 'Add Automation',
          kind: 'primary',
          busyLabel: 'Saving…',
          onClick: async () => {
            const event = eventOf(eventSelect.value);
            const action = actionOf(content.querySelector('#am-action').value);
            const body = { event: event.key, action: action.key };
            if (event.option) body[event.option.key] = typed[event.option.key] ?? event.option.fallback;
            if (action.input) {
              const field = content.querySelector('#am-text');
              const what = action.input === 'command' ? 'the command to run' : 'the message to send';
              fieldError(field, field.value.trim() ? '' : `Type ${what}.`);
              if (!field.value.trim()) {
                field.focus();
                return false;
              }
              body[action.input] = typed[action.input];
            }
            const error = at('error');
            error.hidden = true;
            try {
              await api(id ? 'PUT' : 'POST', id ? `/${id}` : '', body, 'save the automation');
            } catch (err) {
              error.textContent = err.message;
              error.hidden = false;
              return false; // keep the form open
            }
            refresh(id ? 'Automation saved.' : 'Automation added. It is on.');
          },
        },
      ],
    });
  }

  // ----------------------------------------------------------- the examples
  const openExample = (index) => openForm(form.examples[index]);
  const openBlank = () => openForm({ event: 'player-join' });
  root.querySelector('[data-am-examples]')?.addEventListener('click', (e) => {
    const button = e.target.closest('[data-am-example]');
    if (button) openExample(Number(button.dataset.amExample));
  });
  root.querySelector('[data-am-blank]')?.addEventListener('click', openBlank);

  root.querySelector('[data-am-add]')?.addEventListener('click', () => {
    const content = document.createElement('div');
    content.className = 'space-y-2 text-sm';
    content.innerHTML = `
      ${form.examples
        .map(
          (e) => `
        <button type="button" class="w-full rounded-md border border-line bg-inset p-3 text-left transition hover:border-line-strong disabled:cursor-default disabled:opacity-50" data-pick="${e.index}"${e.allowed ? '' : ' disabled'}>
          <span class="block font-medium">${esc(e.title)}</span>
          <span class="mt-0.5 block text-xs text-ink-faint">${esc(e.help)}</span>
        </button>`
        )
        .join('')}
      <button type="button" class="btn w-full" data-pick="blank">Start from Scratch</button>`;
    const modal = openModal({ title: 'Add Automation', content });
    content.addEventListener('click', (e) => {
      const button = e.target.closest('[data-pick]');
      if (!button) return;
      modal.close();
      if (button.dataset.pick === 'blank') openBlank();
      else openExample(Number(button.dataset.pick));
    });
  });

  // --------------------------------------------------------------- the list
  function whatATestDoes(a, player) {
    switch (a.action) {
      case 'say':
        return 'Everyone who is online sees the message.';
      case 'whisper':
        return `${player} sees the message, if they are online.`;
      case 'command':
        return `This runs in the console now: ${player ? a.command.replaceAll('{player}', player) : a.command}`;
      case 'backup':
        return 'This makes a real backup now.';
      case 'restart':
        return 'This restarts the server now, even if someone is playing. Everyone online is disconnected.';
      default:
        return 'This sends the message to Discord now.';
    }
  }

  /** Resolves with a player's name, or null when the person changed their mind. */
  function askPlayer() {
    return new Promise((resolve) => {
      const content = document.createElement('div');
      content.innerHTML = `
        <label class="label" for="am-player">Player to test it with</label>
        <input class="input" id="am-player" list="am-players" autocomplete="off" spellcheck="false" maxlength="17"
          placeholder="Steve" value="${esc(form.players[0] || '')}">
        <datalist id="am-players">${form.players.map((p) => `<option value="${esc(p)}"></option>`).join('')}</datalist>`;
      let picked = null;
      openModal({
        title: 'Test Automation',
        content,
        size: 'sm',
        submitOnEnter: true,
        onClose: () => resolve(picked),
        actions: [
          { label: 'Cancel', kind: 'ghost' },
          {
            label: 'Next',
            kind: 'primary',
            onClick: () => {
              const field = content.querySelector('input');
              const name = field.value.trim();
              if (!PLAYER_NAME_RE.test(name)) {
                fieldError(field, 'Type a player name: up to 16 letters, digits, and underscores.');
                field.focus();
                return false;
              }
              picked = name;
            },
          },
        ],
      });
    });
  }

  async function test(a, button) {
    const player = eventOf(a.event).player ? await askPlayer() : null;
    if (eventOf(a.event).player && !player) return;
    const sure = await confirmDialog({
      title: 'Do it once now?',
      message: whatATestDoes(a, player),
      confirmLabel: 'Do It Now',
      danger: a.action === 'restart',
    });
    if (!sure) return;
    const start = () => api('POST', `/${a.id}/test`, player ? { player } : {}, 'test the automation');
    try {
      if (a.action === 'backup' || a.action === 'restart') {
        await runTask({ title: a.action === 'backup' ? 'Making a backup…' : `Restarting ${serverName}…`, start });
        return refresh(
          a.action === 'backup' ? 'The test worked. The backup was made.' : 'The test worked. The server is restarting.'
        );
      }
      const result = await withBusy(button, 'Testing…', start);
      if (result.ok && !result.output) {
        return toast(a.action === 'command' ? 'The command ran. The server had nothing to say.' : 'The test worked.');
      }
      const content = document.createElement('div');
      content.className = 'space-y-2 text-sm';
      content.innerHTML = `
        ${result.ok ? '' : `<p class="notice notice-danger">${esc(result.error)}</p>`}
        ${result.output ? `<p>The server answered:</p><pre class="console overflow-x-auto whitespace-pre-wrap">${esc(result.output)}</pre>` : ''}`;
      openModal({
        title: result.ok ? 'The Command Ran' : 'The Test Did Not Work',
        content,
        actions: [{ label: 'Close', kind: 'primary' }],
      });
    } catch (err) {
      if (!err.dismissed) fail(err);
    }
  }

  root.addEventListener('click', async (e) => {
    const button = e.target.closest('button');
    if (!button || !button.closest('[data-am-row]')) return;
    const a = found(button);
    if (button.matches('[data-am-test]')) return test(a, button);
    if (button.matches('[data-am-edit]')) return openForm(a, a.id);
    if (!button.matches('[data-am-delete]')) return;
    const sure = await confirmDialog({
      title: 'Delete this automation?',
      message: `${a.sentence}.`,
      detail: 'To stop it for a while, turn it off instead.',
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!sure) return;
    try {
      await withBusy(button, () => api('DELETE', `/${a.id}`, undefined, 'delete the automation'));
      refresh('Automation deleted.');
    } catch (err) {
      fail(err);
    }
  });

  root.addEventListener('change', async (e) => {
    const toggle = e.target.closest('[data-am-toggle]');
    if (!toggle) return;
    const on = toggle.checked;
    toggle.disabled = true;
    try {
      await api('POST', `/${found(toggle).id}/toggle`, { enabled: on }, 'switch the automation');
      refresh(on ? 'Automation turned on.' : 'Automation turned off.');
    } catch (err) {
      toggle.checked = !on;
      toggle.disabled = false;
      fail(err);
    }
  });
}
