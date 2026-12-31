// "When this happens, do that": the Automations tab of a server, and the page of
// all of them, where one automation can be for several servers. Ready-made examples
// open the same short form as an empty start; the server checks everything again.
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
import { timeAgo } from '../lib/datetime.js';

const root = document.querySelector('[data-automations-root]');
if (root) init(root);

function init(root) {
  const { serverId } = root.dataset; // none on the page of all of them
  const base = serverId ? `/api/servers/${serverId}/automations` : '/api/automations';
  enhanceCards(root.querySelector('[data-cards]'));
  const read = (id) => JSON.parse(document.getElementById(id).textContent);
  const automations = read('automations-data');
  const form = read('automations-form');
  const eventOf = (key) => form.events.find((e) => e.key === key);
  const actionOf = (key) => form.actions.find((a) => a.key === key);
  const serverOf = (id) => form.servers.find((s) => s.id === id);
  const found = (el) => automations.find((a) => a.id === el.closest('[data-am-row]').dataset.id);

  async function api(method, path, body, action) {
    let res;
    try {
      res = await fetch(`${base}${path}`, {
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

  /** "Survival", "Survival and Creative", "Survival and 3 more" */
  const nameSome = (list) =>
    list.length < 3 ? list.map((s) => s.name).join(' and ') : `${list[0].name} and ${list.length - 1} more`;

  /** Which servers an automation is for, on the page of all of them. */
  function serversField(start) {
    const picked = new Set(
      start.servers?.map((s) => s.serverId) || (form.servers.length === 1 ? [form.servers[0].id] : [])
    );
    const all = start.scope === 'all';
    // Only an admin is offered every server.
    const scopes = `
        <div class="space-y-2">
          <label class="flex items-center gap-2"><input type="radio" class="msm-radio" name="am-scope" value="all" ${all ? 'checked' : ''}> Every Server, Including New Ones</label>
          <label class="flex items-center gap-2"><input type="radio" class="msm-radio" name="am-scope" value="servers" ${all ? '' : 'checked'}> Only the Ones I Pick</label>
        </div>`;
    return `
      <fieldset data-am-which><legend class="label">Which Servers</legend>
        ${form.everyServer ? scopes : ''}
        <div class="mt-2" data-am-pick${all ? ' hidden' : ''}>
          ${form.servers.length > 8 ? '<input class="input mb-2" type="search" data-am-find placeholder="Search servers…" aria-label="Search servers" autocomplete="off">' : ''}
          <div class="max-h-48 space-y-2 overflow-y-auto rounded-md border border-line bg-inset p-3">
            ${form.servers
              .map(
                (s) =>
                  `<label class="flex items-center gap-2"><input type="checkbox" class="msm-check" value="${esc(s.id)}" ${picked.has(s.id) ? 'checked' : ''}><span class="min-w-0 truncate">${esc(s.name)}</span></label>`
              )
              .join('')}
          </div>
        </div>
        <p class="field-error" data-am-which-error role="alert" hidden>Pick at least one server.</p>
        <p class="help text-warn" data-am-change role="status" hidden></p>
      </fieldset>`;
  }

  // -------------------------------------------------------------- the form
  /** @param {object} start what to fill in @param {string | null} id the automation to change, or null for a new one */
  function openForm(start, id = null) {
    const content = document.createElement('div');
    content.className = 'space-y-4 text-sm';
    const options = (list, selected) =>
      list.map((o) => `<option value="${esc(o.key)}"${o.key === selected ? ' selected' : ''}>${esc(o.label)}</option>`);
    content.innerHTML = `
      ${serverId ? '' : serversField(start)}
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

    const scope = () => content.querySelector('[name=am-scope]:checked')?.value || 'servers';
    const boxes = () => [...content.querySelectorAll('[data-am-pick] input[type=checkbox]')];
    const pickedIds = () => boxes().flatMap((box) => (box.checked ? [box.value] : []));
    /** The servers it would be for, as far as this person may do that there. */
    function chosen() {
      if (serverId || scope() === 'all') return form.servers;
      const ids = pickedIds();
      return form.servers.filter((s) => ids.includes(s.id));
    }

    /** What saving does to the servers it is for, before it does. */
    function drawChange() {
      if (!id || serverId) return;
      const now = new Set(chosen().map((s) => s.id));
      const had = new Set(start.servers.map((s) => s.serverId));
      const added = chosen().filter((s) => !had.has(s.id));
      const dropped = start.servers.filter((s) => !now.has(s.serverId));
      const some = (list) => `${list.length} server${list.length === 1 ? '' : 's'} (${nameSome(list)})`;
      const said = [];
      if (added.length) said.push(`Saving adds it to ${some(added)}${start.startsOn ? '' : ', turned off'}.`);
      if (dropped.length && now.size) said.push(`Saving takes it off ${some(dropped)}.`);
      at('change').textContent = said.join(' ');
      at('change').hidden = !said.length;
    }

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
      const usable = allowed.find((a) => form.servers.some((s) => !s.missing[a.key].length)) || allowed[0];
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
      const without = chosen().filter((s) => s.missing[action.key].length);
      const able = chosen().filter((s) => !s.missing[action.key].length);
      const missing = at('missing');
      missing.hidden = !without.length;
      if (without.length) {
        const caps = [...new Set(without.flatMap((s) => s.missing[action.key]))].join(' and ');
        missing.textContent = `You need the ${caps} permission on ${serverId ? 'this server' : nameSome(without)} for this.`;
      }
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
      const silent = able.filter((s) => !s.discordReady);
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
          action.key === 'notify' && silent.length
            ? `<p class="help text-warn">Discord is not set up for ${serverId ? 'this server' : esc(nameSome(silent))} yet, so nothing would be sent${serverId ? '' : ' there'}. <a class="underline" href="/servers/${esc(silent[0].id)}/discord">Set it up on the Discord tab.</a></p>`
            : ''
        }`;
      const input = box.querySelector('input');
      const key = isCommand ? 'command' : 'text';
      input.value = typed[key];
      const preview = () => {
        typed[key] = input.value;
        const filled = chips.reduce(
          (text, c) => text.replaceAll(`{${c.key}}`, c.sample || able[0]?.name || 'My Server'),
          input.value
        );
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
    drawChange();
    eventSelect.addEventListener('change', () => {
      drawOption();
      drawActions(content.querySelector('#am-action').value);
    });
    enhanceAll(content);
    content.querySelector('[data-am-which]')?.addEventListener('change', () => {
      content.querySelector('[data-am-pick]').hidden = scope() === 'all';
      at('which-error').hidden = true;
      drawInput();
      drawChange();
    });
    content.querySelector('[data-am-find]')?.addEventListener('input', (e) => {
      const wanted = e.target.value.trim().toLowerCase();
      for (const box of boxes()) {
        const label = box.closest('label');
        label.hidden = !label.textContent.toLowerCase().includes(wanted);
      }
    });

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
            if (!serverId) {
              Object.assign(body, { scope: scope(), serverIds: scope() === 'all' ? [] : pickedIds() });
              at('which-error').hidden = body.scope === 'all' || body.serverIds.length > 0;
              if (!at('which-error').hidden) {
                boxes()[0].focus();
                return false;
              }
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

  /**
   * On which server, and for which player. Resolves with null when the person changed
   * their mind, and at once when there is nothing to ask.
   */
  function askWhere(a) {
    const usable = serverId ? form.servers : a.servers.filter((s) => s.canSwitch).map((s) => serverOf(s.serverId));
    const { player } = eventOf(a.event);
    if (usable.length === 1 && !player) return Promise.resolve({ server: usable[0] });
    return new Promise((resolve) => {
      const content = document.createElement('div');
      content.className = 'space-y-4';
      content.innerHTML = `
        ${
          usable.length > 1
            ? `<div><label class="label" for="am-where">Server to test it on</label>
        <select class="input" id="am-where" data-label="Server to test it on">${usable.map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('')}</select></div>`
            : ''
        }
        ${
          player
            ? `<div><label class="label" for="am-player">Player to test it with</label>
        <input class="input" id="am-player" list="am-players" autocomplete="off" spellcheck="false" maxlength="17" placeholder="Steve">
        <datalist id="am-players"></datalist></div>`
            : ''
        }`;
      const where = content.querySelector('#am-where');
      const field = content.querySelector('#am-player');
      const server = () => (where ? serverOf(where.value) : usable[0]);
      const fillPlayers = () => {
        if (!field) return;
        field.value = server().players[0] || '';
        content.querySelector('datalist').innerHTML = server()
          .players.map((p) => `<option value="${esc(p)}"></option>`)
          .join('');
      };
      fillPlayers();
      where?.addEventListener('change', fillPlayers);
      enhanceAll(content);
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
              const name = field?.value.trim();
              if (field && !PLAYER_NAME_RE.test(name)) {
                fieldError(field, 'Type a player name: up to 16 letters, digits, and underscores.');
                field.focus();
                return false;
              }
              picked = { server: server(), player: name };
            },
          },
        ],
      });
    });
  }

  async function test(a, button) {
    const picked = await askWhere(a);
    if (!picked) return;
    const { server, player } = picked;
    const sure = await confirmDialog({
      title: serverId ? 'Do it once now?' : `Do it once now on ${server.name}?`,
      message: whatATestDoes(a, player),
      confirmLabel: 'Do It Now',
      danger: a.action === 'restart',
    });
    if (!sure) return;
    const body = { ...(player ? { player } : {}), ...(serverId ? {} : { serverId: server.id }) };
    const start = () => api('POST', `/${a.id}/test`, body, 'test the automation');
    try {
      if (a.action === 'backup' || a.action === 'restart') {
        await runTask({ title: a.action === 'backup' ? 'Making a backup…' : `Restarting ${server.name}…`, start });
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

  // ------------------------------------------------------ one switch per server
  function openServers(a) {
    const content = document.createElement('div');
    content.className = 'text-sm';
    const lastRun = (s) => {
      if (s.offReason) return `<span class="text-warn">${esc(s.offReason)}</span>`;
      if (s.paused) return '<span class="text-warn">Resting, because it ran too often.</span>';
      if (s.waiting) return 'Waiting for other backups…';
      if (!s.lastRunAt) return 'It has not run yet.';
      const said = s.lastAnswer ? ` The server answered: <span class="font-mono">${esc(s.lastAnswer)}</span>` : '';
      return s.lastNote
        ? `${esc(timeAgo(s.lastRunAt))}: ${esc(s.lastNote)}${said}`
        : `Last run ${esc(timeAgo(s.lastRunAt))}.`;
    };
    content.innerHTML = `
      <p class="text-ink-soft">${esc(a.sentence)}. Each switch is for that server only.</p>
      <ul class="mt-3 divide-y divide-line">${a.servers
        .map(
          (s) => `
        <li class="flex items-start gap-3 py-2.5">
          <div class="min-w-0 flex-1">
            <div class="font-medium break-words">${esc(s.name)}</div>
            <div class="mt-0.5 text-xs text-ink-faint [overflow-wrap:anywhere]">${lastRun(s)}</div>
          </div>
          ${
            s.canSwitch
              ? `<label class="msm-toggle shrink-0"><input type="checkbox" value="${esc(s.serverId)}" aria-label="${esc(s.name)}" autocomplete="off" ${s.enabled ? 'checked' : ''}><span></span></label>`
              : `<span class="text-ink-soft">${s.enabled ? 'On' : 'Off'}</span>`
          }
        </li>`
        )
        .join('')}</ul>`;
    let changed = false;
    content.addEventListener('change', async (e) => {
      const box = e.target;
      const on = box.checked;
      box.disabled = true;
      try {
        await api('POST', `/${a.id}/toggle`, { enabled: on, serverId: box.value }, 'switch the automation');
        changed = true;
      } catch (err) {
        box.checked = !on;
        fail(err);
      }
      box.disabled = false;
    });
    const everywhere = (enabled) => ({
      label: enabled ? 'Turn All On' : 'Turn All Off',
      kind: 'ghost',
      onClick: async () => {
        try {
          await api('POST', `/${a.id}/toggle`, { enabled }, 'switch the automation');
          changed = true;
        } catch (err) {
          fail(err);
          return false;
        }
      },
    });
    openModal({
      title: a.covers,
      content,
      onClose: () => changed && location.reload(),
      actions: [...(a.canSwitch ? [everywhere(false), everywhere(true)] : []), { label: 'Close', kind: 'primary' }],
    });
  }

  root.addEventListener('click', async (e) => {
    const button = e.target.closest('button');
    if (!button || !button.closest('[data-am-row]')) return;
    const a = found(button);
    if (button.matches('[data-am-test]')) return test(a, button);
    if (button.matches('[data-am-edit]')) return openForm(a, a.id);
    if (button.matches('[data-am-servers]')) return openServers(a);
    if (!button.matches('[data-am-delete]')) return;
    const sure = await confirmDialog({
      title: 'Delete this automation?',
      message: `${a.sentence}.`,
      detail: `${a.several ? `It goes from every server it is for: ${a.covers}. ` : ''}To stop it for a while, turn it off instead.`,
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
      const a = found(toggle);
      const where = serverId ? {} : { serverId: a.servers[0].serverId };
      await api('POST', `/${a.id}/toggle`, { enabled: on, ...where }, 'switch the automation');
      refresh(on ? 'Automation turned on.' : 'Automation turned off.');
    } catch (err) {
      toggle.checked = !on;
      toggle.disabled = false;
      fail(err);
    }
  });

  // "Edit for All Its Servers" on a server's tab leads here.
  const wanted = serverId ? null : new URLSearchParams(location.search).get('edit');
  if (wanted) {
    history.replaceState(null, '', location.pathname);
    const a = automations.find((x) => x.id === wanted);
    if (a?.canEdit) openForm(a, a.id);
  }
}
