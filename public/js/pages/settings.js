// Settings page: API key save/test + localization + users CRUD + backup retention.
import { toast } from '../lib/toast.js';
import { friendlyError } from '../lib/errors.js';
import { openModal } from '../lib/modal.js';
import { confirmDialog } from '../lib/confirm.js';
import { withBusy } from '../lib/loading.js';
import { checkFields, fieldError, showErrors, trackUnsaved } from '../lib/forms.js';
import { fillTimezoneSelect, fillCountrySelect } from '../lib/tzPicker.js';
import { initRetentionForm } from '../lib/retention.js';
import { initPanelUpdate } from '../lib/panelUpdate.js';

const page = document.getElementById('settings-page');
const selfEl = document.getElementById('settings-self');
const selfUserId = selfEl ? JSON.parse(selfEl.textContent) : null;
if (page) init();

function init() {
  // ---- CurseForge key ----
  document.getElementById('set-cf-save')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget; // capture before await - currentTarget is null afterwards
    const field = document.getElementById('set-cf-key');
    const key = field.value.trim();
    if (!key) {
      showErrors(page, { 'set-cf-key': 'Paste a key first.' });
      return;
    }
    await withBusy(btn, 'Saving…', async () => {
      const res = await post('/api/keys/curseforge', { key }, { field });
      if (res) {
        toast('Key verified with CurseForge and saved (encrypted).');
        field.value = '';
        field.placeholder = 'Stored, paste another to replace it';
      }
    });
  });
  enterSaves('set-cf-key', 'set-cf-save');
  enterSaves('set-domain', 'set-domain-save');

  // ---- Public domain ----
  document.getElementById('set-domain-save')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const field = document.getElementById('set-domain');
    const publicHost = field.value.trim();
    await withBusy(btn, 'Saving…', async () => {
      const res = await post('/api/settings', { publicHost }, { field });
      if (res) {
        field.value = res.publicHost || '';
        toast(res.publicHost ? `Public domain set to ${res.publicHost}.` : 'Public domain cleared.');
        if (res.cookieSecureWarning) {
          toast(
            'This panel is reachable over plain HTTP, so the login cookie can be read in transit. Put it behind HTTPS ' +
              'and set the secure-cookie option, as described in the README.',
            { kind: 'error', timeout: 12000 }
          );
        }
      }
    });
  });

  // ---- Localization (timezone + country) ----
  const tzSel = document.getElementById('set-tz');
  const ccSel = document.getElementById('set-country');
  const locNote = document.getElementById('set-loc-note');
  if (tzSel && ccSel) {
    (async () => {
      let loc = {
        timezoneAuto: true,
        countryAuto: true,
        timezone: '',
        country: '',
        systemTimezone: '',
        systemCountry: '',
      };
      try {
        const res = await fetch('/api/settings/localization', { headers: { Accept: 'application/json' } });
        const data = await res.json();
        if (data.ok) loc = data.localization;
      } catch {
        /* fall back to auto */
      }
      fillTimezoneSelect(tzSel, loc.timezoneAuto ? 'auto' : loc.timezone, loc.systemTimezone);
      fillCountrySelect(ccSel, loc.countryAuto ? 'auto' : loc.country, loc.systemCountry);
      if (locNote) locNote.textContent = `Currently: ${loc.timezone} · ${loc.locale || ''}`;
    })();

    document.getElementById('set-loc-save')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      await withBusy(btn, 'Saving…', async () => {
        const res = await post('/api/settings/localization', { timezone: tzSel.value, country: ccSel.value });
        if (res) {
          if (locNote)
            locNote.textContent = `Currently: ${res.localization.timezone} · ${res.localization.locale || ''}`;
          toast(`Time zone set to ${res.localization.timezone}. Refresh to apply everywhere.`);
        }
      });
    });
  }

  document.getElementById('set-event-retention-save')?.addEventListener('click', async (e) => {
    const evSel = document.getElementById('set-event-retention');
    const sessSel = document.getElementById('set-session-retention');
    const parse = (el) => (el.value === 'forever' ? 'forever' : Number(el.value));
    await withBusy(e.currentTarget, 'Saving…', async () => {
      const res = await post('/api/settings/analytics', {
        eventRetentionDays: parse(evSel),
        sessionRetentionDays: parse(sessSel),
      });
      if (res) toast('Analytics settings saved.');
    });
  });

  document.getElementById('set-cf-test')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    await withBusy(btn, 'Checking…', async () => {
      // post() returns null (and toasts) on any failure - success is the only branch left.
      const res = await post('/api/keys/curseforge/test', {});
      if (res) toast('Stored key is valid.');
    });
  });

  // ---- Public API (/api/v1) ----
  document.getElementById('public-api-enabled')?.addEventListener('change', async (e) => {
    const el = e.currentTarget;
    const enabled = el.checked;
    el.disabled = true;
    try {
      const res = await post('/api/settings/public-api', { enabled });
      if (res) {
        toast(
          res.enabled
            ? 'Outside apps can connect with their keys again.'
            : 'Outside apps can no longer connect. Their keys are kept.'
        );
      } else {
        el.checked = !enabled; // revert - post() already toasted why
      }
    } finally {
      el.disabled = false;
    }
  });

  document.getElementById('api-token-add')?.addEventListener('click', () => keyModal());

  // One dialog for a new key and for changing what a key may do.
  function keyModal(token = null) {
    let servers = [];
    try {
      servers = JSON.parse(document.getElementById('api-token-servers')?.textContent || '[]');
    } catch {
      /* no server picker */
    }
    const power = Boolean(token?.permissions.includes('power'));
    const all = token ? token.scope.all : true;
    const picked = new Set(token?.scope.serverIds || []);
    const content = document.createElement('div');
    content.className = 'space-y-4';
    content.innerHTML = `
      ${
        token
          ? ''
          : `<div><label class="label" for="at-label">Name</label>
        <input class="input" id="at-label" autocomplete="off" maxlength="60" placeholder="e.g. Status page">
        <p class="help">History shows this name when the key starts or stops a server.</p></div>`
      }
      <fieldset><legend class="label">What It Can Do</legend>
        <div class="space-y-2 text-sm">
          <label class="flex items-center gap-2"><input type="radio" class="msm-radio" name="at-power" value="read" ${power ? '' : 'checked'}> Read Only</label>
          <label class="flex items-center gap-2"><input type="radio" class="msm-radio" name="at-power" value="power" ${power ? 'checked' : ''}> Read, Start, Stop, and Restart</label>
        </div>
        <p class="notice notice-warn mt-2" id="at-power-note">Anyone holding this key can take the servers below down. It never covers servers you create later.</p>
      </fieldset>
      <fieldset><legend class="label">Which Servers</legend>
        <div class="space-y-2 text-sm" id="at-scope-choice">
          <label class="flex items-center gap-2"><input type="radio" class="msm-radio" name="at-scope" value="all" ${all ? 'checked' : ''}> Every Server, Including New Ones</label>
          <label class="flex items-center gap-2"><input type="radio" class="msm-radio" name="at-scope" value="some" ${all ? '' : 'checked'}> Only the Ones I Pick</label>
        </div>
        <div class="mt-2 max-h-48 space-y-2 overflow-y-auto rounded-md border border-line bg-inset p-3 text-sm" id="at-servers" tabindex="-1">
          ${
            servers
              .map(
                (s) =>
                  `<label class="flex items-center gap-2"><input type="checkbox" class="msm-check" value="${escapeHtml(s.id)}" ${picked.has(s.id) ? 'checked' : ''}><span class="min-w-0 truncate">${escapeHtml(s.name)}</span></label>`
              )
              .join('') || '<p class="text-ink-faint">You have no servers yet.</p>'
          }
        </div>
      </fieldset>
      ${
        token
          ? ''
          : `<div><label class="label" for="at-expires">Stop working on (optional)</label>
        <input class="input" id="at-expires" type="datetime-local">
        <p class="help">Leave blank and the key works until you cancel it.</p></div>`
      }`;
    const chosen = (name) => content.querySelector(`input[name="${name}"]:checked`).value;
    // A key that can stop servers never covers "every server": the choice goes away.
    const sync = () => {
      const canPower = chosen('at-power') === 'power';
      content.querySelector('#at-power-note').classList.toggle('hidden', !canPower);
      content.querySelector('#at-scope-choice').classList.toggle('hidden', canPower);
      content.querySelector('#at-servers').classList.toggle('hidden', !canPower && chosen('at-scope') === 'all');
    };
    const serversError = document.createElement('p');
    serversError.className = 'field-error hidden';
    serversError.setAttribute('role', 'alert');
    serversError.textContent = 'Pick at least one server.';
    content.querySelector('#at-servers').after(serversError);
    content.addEventListener('change', () => {
      sync();
      serversError.classList.add('hidden');
    });
    sync();
    openModal({
      submitOnEnter: true,
      title: token ? `Change "${token.label}"` : 'New Access Key',
      content,
      actions: [
        { label: 'Cancel', kind: 'ghost' },
        {
          label: token ? 'Save' : 'Create',
          kind: 'primary',
          busyLabel: token ? 'Saving…' : 'Creating…',
          onClick: async () => {
            const canPower = chosen('at-power') === 'power';
            const scopeAll = !canPower && chosen('at-scope') === 'all';
            const serverIds = scopeAll
              ? []
              : [...content.querySelectorAll('#at-servers input:checked')].map((box) => box.value);
            const label = content.querySelector('#at-label')?.value.trim();
            if (!token && !label) {
              showErrors(content, { 'at-label': 'Give the key a name first.' });
              return false;
            }
            if (!scopeAll && !serverIds.length) {
              serversError.classList.remove('hidden');
              (content.querySelector('#at-servers input') || content.querySelector('#at-servers')).focus();
              return false;
            }
            const access = { power: canPower, scopeAll, serverIds };
            if (token) {
              if (!(await send('PUT', `/api/api-tokens/${token.id}/access`, access, 'change that key'))) return false;
              toast('Key changed.');
              setTimeout(() => location.reload(), 600);
              return true;
            }
            const expires = content.querySelector('#at-expires');
            const expiresRaw = expires.value;
            if (expires.validity.badInput || (expiresRaw && new Date(expiresRaw) <= new Date())) {
              showErrors(content, { 'at-expires': 'Pick a day and time that is still to come.' });
              return false;
            }
            const res = await post('/api/api-tokens', {
              label,
              ...access,
              expiresAt: expiresRaw ? new Date(expiresRaw).toISOString() : undefined,
            });
            if (!res) return false;
            revealTokenModal(res.token.token);
          },
        },
      ],
    });
  }

  /** Enter in a field presses the button that saves it. */
  function enterSaves(fieldId, buttonId) {
    document.getElementById(fieldId)?.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.isComposing) return;
      e.preventDefault();
      document.getElementById(buttonId).click();
    });
  }

  /**
   * The answer, or null after saying why not: under `field` when the panel
   * refused what is in it, in a toast otherwise. `field` may pick by status.
   */
  async function send(method, url, body, action, { field = null } = {}) {
    try {
      const res = await fetch(url, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined,
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok !== false) return data;
      const at = typeof field === 'function' ? field(res.status) : [400, 409].includes(res.status) && field;
      if (at && data.error) {
        fieldError(at, data.error);
        at.focus();
        return null;
      }
      toast(data.error || friendlyError(res, { action }), { kind: 'error', timeout: 8000 });
    } catch (err) {
      toast(friendlyError(err, { action }), { kind: 'error' });
    }
    return null;
  }

  initDiscordBot();

  // ---- Discord bot ----
  function initDiscordBot() {
    const card = document.getElementById('bot-card');
    if (!card) return;
    const el = (id) => document.getElementById(id);
    let bot = JSON.parse(el('bot-data').textContent);
    let timer = null;

    // One word for every state, and the reason next to it.
    const STATES = {
      off: ['Off', 'badge', () => 'The bot is not connected to Discord.'],
      connecting: ['Connecting…', 'badge badge-info', () => ''],
      connected: ['Connected', 'badge badge-ok', () => 'The bot is online and answers its commands.'],
      waiting: ['Not Connected', 'badge badge-warn', (b) => `${b.reason} ${nextTry(b.retryInSec)}`],
      failed: ['Not Connected', 'badge badge-danger', (b) => b.reason],
    };
    const nextTry = (sec) => {
      if (sec > 5400) return `Next try in about ${Math.round(sec / 3600)} hours.`;
      if (sec > 90) return `Next try in about ${Math.round(sec / 60)} minutes.`;
      return `Next try in ${sec} ${sec === 1 ? 'second' : 'seconds'}.`;
    };

    function render() {
      const [word, badge, reason] = STATES[bot.state] || STATES.off;
      card.dataset.botState = bot.state;
      el('bot-badge').textContent = word;
      el('bot-badge').className = badge;
      el('bot-reason').textContent = reason(bot);
      el('bot-invite').classList.toggle('hidden', !bot.inviteUrl);
      if (bot.inviteUrl) el('bot-invite').href = bot.inviteUrl;
      el('bot-reconnect').classList.toggle('hidden', !['waiting', 'failed'].includes(bot.state));
      el('bot-remove').classList.toggle('hidden', !bot.hasToken);
      clearTimeout(timer);
      // Follow a connection that is on its way; look in now and then otherwise.
      if (bot.enabled) timer = setTimeout(refresh, bot.state === 'connecting' ? 1500 : 10000);
    }
    async function refresh() {
      if (!document.hidden) {
        try {
          const res = await fetch('/api/settings/discord-bot');
          const data = await res.json();
          if (data.ok) bot = data.bot;
        } catch {
          /* the panel is away for a moment; the next look tells */
        }
      }
      render();
    }
    function show(data) {
      if (!data) return false;
      bot = data.bot;
      el('bot-enabled').checked = bot.enabled;
      el('bot-token').value = '';
      el('bot-token').placeholder = bot.hasToken
        ? 'Stored, leave blank to keep'
        : 'Paste the token from the Developer Portal';
      el('bot-guild').value = bot.guildId;
      unsaved.saved();
      render();
      return true;
    }
    render();

    const unsaved = trackUnsaved(card, {
      onChange: (dirty) => el('bot-dirty').classList.toggle('hidden', !dirty),
    });
    enterSaves('bot-token', 'bot-save');
    enterSaves('bot-guild', 'bot-save');
    el('bot-save').addEventListener('click', (e) =>
      withBusy(e.currentTarget, 'Saving…', async () => {
        if (!checkFields(card)) return;
        const body = { enabled: el('bot-enabled').checked, guildId: el('bot-guild').value.trim() };
        const token = el('bot-token').value.trim();
        if (token) body.token = token; // blank = keep the stored one
        if (show(await send('POST', '/api/settings/discord-bot', body, 'save the Discord bot'))) {
          toast(bot.enabled ? 'Discord bot saved. Connecting now.' : 'Discord bot saved. It is off.');
        }
      })
    );
    el('bot-add-server')?.addEventListener('click', () => {
      const content = document.createElement('div');
      content.innerHTML = `<label class="label" for="bot-server">Server</label><select class="input" id="bot-server"></select>
        <p class="help">You choose the roles and people on that server's own Discord page.</p>`;
      const select = content.querySelector('select');
      for (const s of JSON.parse(el('bot-others').textContent)) select.append(new Option(s.name, s.id));
      openModal({
        title: 'Add Server',
        size: 'sm',
        content,
        submitOnEnter: true,
        actions: [
          { label: 'Cancel', kind: 'ghost' },
          {
            label: 'Choose Who',
            kind: 'primary',
            onClick: () => location.assign(`/servers/${encodeURIComponent(select.value)}/discord#ig-bot`),
          },
        ],
      });
    });
    el('bot-reconnect').addEventListener('click', (e) =>
      withBusy(e.currentTarget, 'Connecting…', async () => {
        show(await send('POST', '/api/settings/discord-bot/reconnect', {}, 'connect the Discord bot'));
      })
    );
    el('bot-remove').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      const ok = await confirmDialog({
        title: 'Remove the bot token?',
        message:
          'The bot goes offline and the panel forgets the token. Who may use it on each server is kept. If somebody else saw the token, also reset it in the Developer Portal.',
        confirmLabel: 'Remove Token',
        danger: true,
      });
      if (!ok) return;
      await withBusy(btn, 'Removing…', async () => {
        if (show(await send('DELETE', '/api/settings/discord-bot/token', undefined, 'remove the bot token'))) {
          toast('Bot token removed.');
        }
      });
    });
  }

  function revealTokenModal(token) {
    const content = document.createElement('div');
    content.className = 'space-y-3';

    const row = document.createElement('div');
    row.className = 'flex flex-wrap gap-2';
    const field = document.createElement('input');
    field.className = 'input min-w-0 flex-1 font-mono';
    field.readOnly = true;
    field.value = token;
    field.addEventListener('focus', () => field.select());
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'btn';
    copyBtn.textContent = 'Copy';
    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(token);
        copyBtn.textContent = 'Copied';
        toast('Key copied to the clipboard.');
        setTimeout(() => (copyBtn.textContent = 'Copy'), 1500);
      } catch {
        field.focus();
        toast('Press Ctrl+C to copy.', { kind: 'error' });
      }
    });
    row.append(field, copyBtn);
    content.appendChild(row);

    content.insertAdjacentHTML(
      'beforeend',
      '<p class="notice notice-danger">You\'ll only see this key once, so copy it somewhere safe now. For security, the panel doesn\'t store a copy it can show you later.</p>'
    );
    openModal({
      title: 'Copy Your Access Key Now',
      size: 'sm',
      content,
      actions: [{ label: 'Done', kind: 'primary', onClick: () => setTimeout(() => location.reload(), 300) }],
    });
  }

  function escapeHtml(s) {
    return String(s).replace(
      /[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
    );
  }

  // ---- Users ----
  document.getElementById('users-table')?.addEventListener('change', async (e) => {
    const select = e.target.closest('[data-user-role]');
    if (!select || select.dataset.reverting) return;
    const row = select.closest('[data-user-id]');
    select.disabled = true; // locks the enhanced trigger too (select.js mirrors it)
    try {
      const res = await post(`/api/users/${row.dataset.userId}/role`, { role: select.value });
      if (res) {
        select.dataset.prevRole = select.value;
        select.closest('td').dataset.text = select.selectedOptions[0].textContent.trim();
        toast(`${row.dataset.username} is now ${select.value}.`);
      } else {
        // Revert in place - the old reload wiped the error toast before it
        // could be read. The change dispatch only resyncs the trigger label.
        select.dataset.reverting = '1';
        select.value = select.dataset.prevRole || select.value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
        delete select.dataset.reverting;
      }
    } finally {
      select.disabled = false;
    }
  });

  // Row menu items (Set Password / Reset 2FA / Delete) live in the per-row
  // overflow menu, which dropdown.js portals to <body> - so they're
  // document-delegated and carry their own data-user-id/data-username rather
  // than relying on closest('[data-user-id]') finding the row. The menu itself
  // is gone (dropdown.js removes it) by the time an async action here
  // resolves, so busy-state goes on the row's still-present kebab trigger.
  function menuTriggerFor(userId) {
    return document.querySelector(`[data-user-id="${CSS.escape(userId)}"] [data-menu]`);
  }

  document.addEventListener('click', async (e) => {
    const passBtn = e.target.closest('[data-user-password]');
    const totpResetBtn = e.target.closest('[data-user-totp-reset]');
    const delBtn = e.target.closest('[data-user-delete]');
    const tokenRevokeBtn = e.target.closest('[data-token-revoke]');
    const tokenEditBtn = e.target.closest('[data-token-edit]');
    if (tokenEditBtn) {
      keyModal(JSON.parse(tokenEditBtn.dataset.token));
      return;
    }
    if (tokenRevokeBtn) {
      const { tokenId, label } = tokenRevokeBtn.dataset;
      const ok = await confirmDialog({
        title: `Cancel the key "${label}"?`,
        message:
          "Any app still using this key stops working right away. You can't bring the same key back, so you'd need to make a new one.",
        confirmLabel: 'Cancel Key',
        danger: true,
      });
      if (!ok) return;
      await withBusy(tokenRevokeBtn, async () => {
        const res = await fetch(`/api/api-tokens/${tokenId}`, { method: 'DELETE' });
        const data = await res.json().catch(() => ({}));
        if (data.ok) {
          toast('Key cancelled.');
          document.querySelector(`#api-tokens-table tr[data-token-id="${CSS.escape(tokenId)}"]`)?.remove();
        } else {
          toast(data.error || friendlyError(res, { action: 'cancel that key' }), { kind: 'error' });
        }
      });
      return;
    }
    if (passBtn) {
      passwordModal(passBtn.dataset.userId, passBtn.dataset.username);
    } else if (totpResetBtn) {
      const { userId, username } = totpResetBtn.dataset;
      const ok = await confirmDialog({
        title: `Reset two-factor auth for ${username}?`,
        message:
          'Any in-progress sign-in is cancelled, and they must set up a new authenticator app the next time they sign in.',
        confirmLabel: 'Reset',
        danger: true,
      });
      if (!ok) return;
      await withBusy(menuTriggerFor(userId), async () => {
        const res = await post(`/api/users/${userId}/totp/disable`, {});
        if (res) {
          toast('Two-factor authentication reset.');
          setTimeout(() => location.reload(), 600);
        }
      });
    } else if (delBtn) {
      const { userId, username } = delBtn.dataset;
      const ok = await confirmDialog({
        title: `Delete user ${username}?`,
        message: 'They will be signed out and lose all access.',
        confirmLabel: 'Delete User',
        danger: true,
      });
      if (!ok) return;
      await withBusy(menuTriggerFor(userId), async () => {
        const res = await fetch(`/api/users/${userId}`, { method: 'DELETE' });
        const data = await res.json().catch(() => ({}));
        if (data.ok) {
          toast('User deleted.');
          document.querySelector(`[data-user-id="${CSS.escape(userId)}"]`)?.remove();
        } else {
          toast(data.error || friendlyError(res, { action: 'delete that user' }), { kind: 'error' });
        }
      });
    }
  });

  document.getElementById('user-add')?.addEventListener('click', () => {
    const content = document.createElement('div');
    content.className = 'space-y-3';
    content.innerHTML = `
      <div><label class="label" for="nu-name">Username</label><input class="input" id="nu-name" autocomplete="off" autocapitalize="off" spellcheck="false" required minlength="2" maxlength="32" pattern="[a-zA-Z0-9_.\\-]+" data-error="Use letters, numbers, underscores, periods, and hyphens only."></div>
      <div><label class="label" for="nu-pass">Password</label><input class="input" id="nu-pass" type="password" autocomplete="new-password" required minlength="8" maxlength="200"><p class="help">At least 8 characters.</p></div>
      <div><label class="label" for="nu-role">Role</label>
        <select class="input" id="nu-role" data-label="Role">
          <option value="viewer">Viewer (Read-Only)</option>
          <option value="operator">Operator (Manage Servers)</option>
          <option value="admin">Admin (Full Access)</option>
        </select>
      </div>`;
    openModal({
      submitOnEnter: true,
      title: 'Add User',
      content,
      actions: [
        { label: 'Cancel', kind: 'ghost' },
        {
          label: 'Create User',
          kind: 'primary',
          busyLabel: 'Creating…',
          onClick: async () => {
            const body = {
              username: content.querySelector('#nu-name').value.trim(),
              password: content.querySelector('#nu-pass').value,
              role: content.querySelector('#nu-role').value,
            };
            if (!checkFields(content)) return false;
            const res = await post('/api/users', body, { field: content.querySelector('#nu-name') });
            if (!res) return false;
            toast(`User ${body.username} created.`);
            setTimeout(() => location.reload(), 600);
          },
        },
      ],
    });
  });

  function passwordModal(userId, username) {
    const isSelf = userId === selfUserId;
    const content = document.createElement('div');
    content.className = 'space-y-3';
    // The acting admin's own password is asked for before any password changes, like the
    // account 2FA routes do: a stolen session alone can't take over accounts.
    content.innerHTML = `
      <div><label class="label" for="pw-new"></label><input class="input" id="pw-new" type="password" autocomplete="new-password" required minlength="8" maxlength="200"><p class="help">At least 8 characters.${isSelf ? ' You sign in again with it everywhere.' : ''}</p></div>
      <div><label class="label" for="pw-current">Confirm with your current password</label><input class="input" id="pw-current" type="password" autocomplete="current-password" required></div>`;
    // textContent: a username is typed by a person.
    content.querySelector('label').textContent = isSelf ? 'Set your new password' : `New password for ${username}`;
    openModal({
      submitOnEnter: true,
      title: isSelf ? 'Change Your Password' : 'Set Password',
      size: 'sm',
      content,
      actions: [
        { label: 'Cancel', kind: 'ghost' },
        {
          label: isSelf ? 'Change Password' : 'Set Password',
          kind: 'primary',
          busyLabel: 'Saving…',
          onClick: async () => {
            const next = content.querySelector('#pw-new');
            const current = content.querySelector('#pw-current');
            if (!checkFields(content)) return false;
            const res = await post(
              `/api/users/${userId}/password`,
              { password: next.value, currentPassword: current.value },
              { field: (status) => ({ 400: next, 401: current })[status] }
            );
            if (!res) return false;
            if (res.signedOutAll) {
              toast('Password updated. Sign in again with your new password.', { timeout: 4000 });
              setTimeout(() => {
                location.href = '/login';
              }, 800);
            } else {
              toast(`Password for ${username} changed. They sign in again with it.`);
            }
            return true;
          },
        },
      ],
    });
  }

  function post(url, body, options) {
    return send('POST', url, body, 'save that change', options);
  }

  initPanelUpdate();

  // ---- Defaults for new servers ----
  const dfltSave = document.getElementById('dflt-save');
  if (dfltSave) {
    const note = document.getElementById('dflt-note');
    const FIELDS = [
      ['dflt-heap', 'heapMb'],
      ['dflt-container', 'containerMemoryMb'],
      ['dflt-cpus', 'cpus'],
      ['dflt-quota', 'diskQuotaGb'],
      ['dflt-warnpct', 'quotaWarnPct'],
      ['dflt-critpct', 'quotaCriticalPct'],
    ];
    const inputs = Object.fromEntries(FIELDS.map(([id, key]) => [key, document.getElementById(id)]));
    const apply = (res) => {
      if (!res) return;
      kept = res.defaults;
      for (const [key, el] of Object.entries(inputs)) el.value = res.defaults[key];
      const customized = FIELDS.some(([, key]) => Number(inputs[key].value) !== Number(inputs[key].dataset.default));
      note.textContent = customized
        ? 'Custom defaults are set. The wizard and new servers use these.'
        : 'Using the built-in defaults from .env and this machine.';
      unsaved.saved();
    };
    const defaultsCard = document.getElementById('defaults-card');
    const unsaved = trackUnsaved(defaultsCard);
    // The API leaves the setting of an emptied field as it is, so the field says that too.
    let kept = Object.fromEntries(FIELDS.map(([, key]) => [key, inputs[key].value]));
    const refill = () => {
      for (const [key, el] of Object.entries(inputs)) {
        if (el.value === '' && !el.validity.badInput) el.value = kept[key];
      }
    };
    for (const el of Object.values(inputs)) el.addEventListener('change', refill);
    for (const [id] of FIELDS) enterSaves(id, 'dflt-save');
    dfltSave.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      refill();
      if (!checkFields(defaultsCard)) return;
      if (Number(inputs.quotaWarnPct.value) >= Number(inputs.quotaCriticalPct.value)) {
        showErrors(defaultsCard, { 'dflt-warnpct': 'Keep the warning below the critical value.' });
        return;
      }
      await withBusy(btn, 'Saving…', async () => {
        const body = Object.fromEntries(FIELDS.map(([, key]) => [key, inputs[key].value]));
        const res = await post('/api/settings/defaults', body, { field: inputs.heapMb });
        if (res) {
          apply(res);
          toast('Defaults for new servers saved.');
        }
      });
    });
    document.getElementById('dflt-restore').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      const ok = await confirmDialog({
        title: 'Restore built-in defaults?',
        message: 'Your custom values are discarded. Every field goes back to the .env / machine-detected default.',
        confirmLabel: 'Restore',
        danger: true,
      });
      if (!ok) return;
      await withBusy(btn, 'Restoring…', async () => {
        const res = await post('/api/settings/defaults', { reset: true });
        if (res) {
          apply(res);
          toast('Defaults reset to the built-in values.');
        }
      });
    });
  }

  // ---- Backup retention (panel-wide policy) ----
  const retentionForm = document.querySelector('#retention-card [data-retention-form]');
  if (retentionForm) {
    initRetentionForm(retentionForm, {
      previewUrl: '/api/backups/retention/preview',
      saveUrl: '/api/backups/retention',
      applyUrl: '/api/backups/retention/apply',
    });
    // Fills the fields only; Save still previews before anything changes.
    const builtins = document.getElementById('ret-builtins');
    builtins?.addEventListener('click', () => {
      const values = JSON.parse(builtins.dataset.values || '{}');
      for (const el of retentionForm.querySelectorAll('[data-retention-key]')) {
        if (values[el.dataset.retentionKey] === undefined) continue;
        el.value = values[el.dataset.retentionKey];
        el.dispatchEvent(new Event('input', { bubbles: true })); // counts as an edit
      }
      toast('Built-in values filled in. Save to use them.', { kind: 'info' });
    });
  }

  // ---- Sign-in lockouts ----
  const lockBody = document.getElementById('lockouts-body');
  const clearAllBtn = document.getElementById('lockouts-clear-all');
  if (lockBody) {
    const esc = (s) =>
      String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
    const renderLockouts = (list) => {
      if (!list.length) {
        lockBody.textContent = 'No accounts are locked out right now.';
        clearAllBtn.classList.add('hidden');
        return;
      }
      clearAllBtn.classList.remove('hidden');
      lockBody.innerHTML = `
        <div class="overflow-x-auto"><table class="table-base table-stack" data-table="lockouts" data-table-noun="lock|locks"><thead><tr>
          <th data-col="account" data-locked>Account</th><th data-col="scope" data-filter="choice">Scope</th><th data-col="address">Address</th><th data-col="fails" data-type="number" data-first="desc">Fails</th><th data-col="clears" data-type="number">Clears In</th><th data-type="none" class="text-right">Actions</th>
        </tr></thead><tbody>${list
          .map(
            (l) => `<tr>
              <td data-th="Account" class="font-medium">${esc(l.username)}</td>
              <td data-th="Scope">${l.scope === 'account' ? 'Whole Account' : 'This Address'}</td>
              <td data-th="Address" class="font-mono text-xs">${esc(l.ip || '-')}</td>
              <td data-th="Fails" class="tabular-nums">${l.count}</td>
              <td data-th="Clears In" class="tabular-nums" data-value="${l.minutesLeft}">${l.minutesLeft} min</td>
              <td data-th="" class="text-right"><button class="btn btn-ghost btn-sm" data-unlock data-username="${esc(l.username)}" ${l.ip ? `data-ip="${esc(l.ip)}"` : ''}>Unlock</button></td>
            </tr>`
          )
          .join('')}</tbody></table></div>`;
    };
    const load = async () => {
      try {
        const res = await fetch('/api/auth/lockouts', { headers: { Accept: 'application/json' } });
        const data = await res.json();
        if (res.ok && data.ok) renderLockouts(data.lockouts);
        else lockBody.textContent = 'Could not load the lockout list.';
      } catch {
        lockBody.textContent = 'Could not load the lockout list.';
      }
    };
    lockBody.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-unlock]');
      if (!btn) return;
      await withBusy(btn, 'Unlocking…', async () => {
        const res = await post('/api/auth/lockouts/clear', { username: btn.dataset.username, ip: btn.dataset.ip });
        if (res) {
          toast(`Unlocked "${btn.dataset.username}".`);
          renderLockouts(res.lockouts);
        }
      });
    });
    clearAllBtn?.addEventListener('click', async (e) => {
      const ok = await confirmDialog({
        title: 'Clear all locks?',
        message: 'Every locked account and address will be able to try signing in again immediately.',
        confirmLabel: 'Clear All Locks',
      });
      if (!ok) return;
      await withBusy(e.currentTarget, 'Clearing…', async () => {
        const res = await post('/api/auth/lockouts/clear', { all: true });
        if (res) {
          toast(`Cleared ${res.removed} lock${res.removed === 1 ? '' : 's'}.`);
          renderLockouts(res.lockouts);
        }
      });
    });
    load();
  }
}
