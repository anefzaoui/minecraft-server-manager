// Integrations pages (under Settings): Discord webhook config, invite helper,
// public status page, and chatbot settings. Each renders as its own page now,
// so every DOM lookup below is guarded - a section that isn't on the current
// page simply gets no handlers wired.
import { formatDateTime } from '../lib/datetime.js';
import { toast } from '../lib/toast.js';
import { friendlyError } from '../lib/errors.js';
import { checkFields, fieldError, showErrors, trackUnsaved } from '../lib/forms.js';
import { setBusy, withBusy } from '../lib/loading.js';
import { reveal } from '../lib/motion.js';

const root = document.getElementById('ig-root');
if (root) init();

function init() {
  const serverId = root.dataset.serverId;
  const invite = JSON.parse(root.dataset.invite || '{}');

  // The switches look live but only apply on Save: say what is pending, and
  // don't let the page go without a word. Returns "this is saved now".
  function guard(key, card, options = {}) {
    if (!card) return () => {};
    const hint = root.querySelector(`[data-ig-dirty="${key}"]`);
    const tracker = trackUnsaved(card, { ...options, onChange: (dirty) => hint?.classList.toggle('hidden', !dirty) });
    return () => tracker.saved();
  }
  const cardOf = (id) => document.getElementById(id)?.closest('.card');
  const cleanDc = guard('dc', cardOf('ig-dc-save'));
  const cleanSp = guard('sp', cardOf('ig-sp-save'));
  // Its save button is a long way below most of its fields: a bar brings it along.
  const cleanWz = guard('wz', document.getElementById('ig-wizard'), { onSave: () => saveWizard() });

  function wizardConnection() {
    return {
      baseUrl: document.getElementById('ig-wz-url')?.value.trim() || '',
      model: document.getElementById('ig-wz-model')?.value.trim() || '',
      apiKey: document.getElementById('ig-wz-key')?.value || undefined,
    };
  }

  function lineList(id) {
    return (document.getElementById(id)?.value || '')
      .split(/[\n,]+/)
      .map((value) => value.trim())
      .filter(Boolean);
  }

  document.getElementById('ig-wz-models-load')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    await withBusy(btn, 'Loading…', async () => {
      const res = await api(`/api/servers/${serverId}/wizard/models`, 'POST', wizardConnection());
      if (!res.ok) return;
      const datalist = document.getElementById('ig-wz-models');
      datalist.replaceChildren(
        ...res.data.models.map((name) => Object.assign(document.createElement('option'), { value: name }))
      );
      toast(
        res.data.models.length
          ? `Found ${res.data.models.length} ${res.data.models.length === 1 ? 'model' : 'models'}. Pick one in the field.`
          : 'Connected, but no models were listed.',
        {
          kind: res.data.models.length ? 'success' : 'info',
        }
      );
    });
  });

  document.getElementById('ig-wz-test')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const conn = wizardConnection();
    if (!conn.model) {
      showErrors(root, { 'ig-wz-model': 'Enter a model, or pick one with Discover.' });
      return;
    }
    await withBusy(btn, 'Testing…', async () => {
      const res = await api(`/api/servers/${serverId}/wizard/test`, 'POST', conn);
      if (res.ok) {
        toast(`Test reply received: "${res.data.reply}".`, { kind: 'success', timeout: 8000 });
      }
    });
  });

  document.getElementById('ig-wz-save')?.addEventListener('click', (e) => {
    if (checkFields(document.getElementById('ig-wizard'))) withBusy(e.currentTarget, 'Saving…', saveWizard);
  });

  /** false when it didn't save. */
  async function saveWizard() {
    const conn = wizardConnection();
    const body = {
      enabled: document.getElementById('ig-wz-enabled').checked,
      invocationName: document.getElementById('ig-wz-name').value.trim(),
      ...conn,
      clearApiKey: Boolean(document.getElementById('ig-wz-key-clear')?.checked),
      retentionDays: Number(document.getElementById('ig-wz-retention').value),
      systemPrompt: document.getElementById('ig-wz-prompt').value,
      welcomeEnabled: document.getElementById('ig-wz-welcome-enabled').checked,
      welcomeMessage: document.getElementById('ig-wz-welcome-message').value,
      checkinMinutes: Number(document.getElementById('ig-wz-checkin-minutes').value),
      checkinMessage: document.getElementById('ig-wz-checkin-message').value,
      conversationMinutes: Number(document.getElementById('ig-wz-conversation-minutes').value),
      powersEnabled: document.getElementById('ig-wz-powers-enabled').checked,
      powersDryRun: document.getElementById('ig-wz-dry-run').checked,
      powerTesters: lineList('ig-wz-testers'),
      powerControllers: lineList('ig-wz-controllers'),
      giftItems: lineList('ig-wz-gifts'),
      giftMaxCount: Number(document.getElementById('ig-wz-gift-max').value),
      powerCooldownSec: Number(document.getElementById('ig-wz-power-cooldown').value),
      powerFlags: Object.fromEntries(
        [...root.querySelectorAll('[data-wz-power]')].map((box) => [box.dataset.wzPower, box.checked])
      ),
    };
    const res = await api(`/api/servers/${serverId}/wizard`, 'POST', body);
    if (!res.ok) return false;
    toast(
      res.data.wizard.enabled
        ? `Chatbot enabled. Players can say @${res.data.wizard.invocationName}.`
        : 'Chatbot settings saved. The chatbot is off.'
    );
    document.getElementById('ig-wz-key').value = '';
    if (document.getElementById('ig-wz-key-clear')) document.getElementById('ig-wz-key-clear').checked = false;
    cleanWz();
    return true;
  }

  // ---- What the chatbot said and did, as tables ----
  function showLog(btn, { url, section, rows, empty }) {
    return withBusy(btn, 'Loading…', async () => {
      const res = await api(url, 'GET');
      if (!res.ok) return;
      const box = document.getElementById(section);
      const list = rows(res.data);
      const body = box.querySelector('tbody');
      body.replaceChildren(
        ...list.map(({ at, who, text, bad }) => {
          const tr = document.createElement('tr');
          const cell = (name, className, value) => {
            const td = document.createElement('td');
            td.dataset.th = name;
            td.className = className;
            td.textContent = value;
            tr.append(td);
            return td;
          };
          cell('When', 'whitespace-nowrap text-xs text-ink-faint', formatDateTime(at)).dataset.value = at;
          cell('Who', 'text-xs font-medium [overflow-wrap:anywhere]', who);
          cell(
            'Message',
            `whitespace-pre-wrap text-xs [overflow-wrap:anywhere] ${bad ? 'text-danger' : 'text-ink-soft'}`,
            text
          );
          return tr;
        })
      );
      if (!list.length) {
        const td = Object.assign(document.createElement('td'), { colSpan: 3, textContent: empty });
        td.className = 'p-6 text-center text-sm text-ink-faint';
        body.append(Object.assign(document.createElement('tr')));
        body.lastElementChild.append(td);
      }
      reveal(box, true);
    });
  }

  document.getElementById('ig-wz-transcripts')?.addEventListener('click', (e) =>
    showLog(e.currentTarget, {
      url: `/api/servers/${serverId}/wizard/transcripts?limit=250`,
      section: 'ig-wz-transcript-list',
      rows: (data) =>
        data.transcripts.map((t) => ({ at: t.created_at, who: t.speaker, text: t.content, bad: t.role === 'error' })),
      empty: 'No conversations are kept for this server.',
    })
  );
  document.getElementById('ig-wz-power-audit')?.addEventListener('click', (e) =>
    showLog(e.currentTarget, {
      url: `/api/servers/${serverId}/wizard/powers/audit?limit=100`,
      section: 'ig-wz-power-audit-list',
      rows: (data) => data.events.map((ev) => ({ at: ev.created_at, who: ev.actor, text: ev.summary })),
      empty: 'The chatbot has not used a power on this server yet.',
    })
  );

  // ---- Discord ----
  document.getElementById('ig-dc-save')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget; // capture before await - currentTarget is null afterwards
    const url = document.getElementById('ig-dc-url').value.trim();
    const body = {
      enabled: document.getElementById('ig-dc-enabled').checked,
      events: {},
    };
    for (const box of root.querySelectorAll('[data-dc-event]')) {
      body.events[box.dataset.dcEvent] = box.checked;
    }
    if (url) body.webhookUrl = url; // blank = keep the stored URL
    await withBusy(btn, 'Saving…', async () => {
      const res = await api(`/api/servers/${serverId}/integrations/discord`, 'POST', body, {
        field: url && document.getElementById('ig-dc-url'),
      });
      if (res.ok) {
        toast('Discord settings saved.');
        document.getElementById('ig-dc-url').value = '';
        cleanDc();
        document.getElementById('ig-dc-test').disabled = !res.data.discord.hasWebhook;
      }
    });
  });

  document.getElementById('ig-dc-test')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget; // capture before await - currentTarget is null afterwards
    await withBusy(btn, 'Sending…', async () => {
      const res = await api(`/api/servers/${serverId}/integrations/discord/test`, 'POST');
      if (res.ok) toast('Test message sent. Check your Discord channel.');
    });
  });

  // ---- Discord bot: who may use it on this server (admins only) ----
  const botRoles = document.getElementById('ig-bot-roles');
  const botUsers = document.getElementById('ig-bot-users');
  if (botRoles && botUsers) {
    const cleanBot = guard('bot', document.getElementById('ig-bot'));
    const chips = document.getElementById('ig-bot-role-names');
    const syncChips = () => {
      const listed = lineList('ig-bot-roles');
      for (const chip of chips.children)
        chip.setAttribute('aria-pressed', String(listed.includes(chip.dataset.roleId)));
    };
    botRoles.addEventListener('input', syncChips);

    // The names come from Discord, so they are there only while the bot is
    // connected. Without them the ids in the box work just the same.
    fetch('/api/settings/discord-bot/roles')
      .then((res) => res.json())
      .then(({ roles = [] }) => {
        for (const role of roles) {
          const chip = document.createElement('button');
          chip.type = 'button';
          chip.className = 'chip';
          chip.dataset.roleId = role.id;
          chip.textContent = role.name;
          chip.addEventListener('click', () => {
            const listed = lineList('ig-bot-roles');
            const next = listed.includes(role.id) ? listed.filter((id) => id !== role.id) : [...listed, role.id];
            botRoles.value = next.join('\n');
            botRoles.dispatchEvent(new Event('change'));
            syncChips();
          });
          chips.append(chip);
        }
        chips.classList.toggle('hidden', !roles.length);
        chips.classList.toggle('flex', roles.length > 0);
        syncChips();
      })
      .catch(() => {});

    document.getElementById('ig-bot-save').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      const body = { roleIds: lineList('ig-bot-roles'), userIds: lineList('ig-bot-users') };
      let fine = true;
      for (const [field, ids] of [
        [botUsers, body.userIds],
        [botRoles, body.roleIds],
      ]) {
        const wrong = ids.find((id) => !/^\d{17,20}$/.test(id));
        fieldError(field, wrong ? `"${wrong.slice(0, 30)}" is not a Discord ID. Those are 17 to 20 digits.` : '');
        if (wrong) {
          fine = false;
          field.focus();
        }
      }
      if (!fine) return;
      await withBusy(btn, 'Saving…', async () => {
        const res = await api(`/api/servers/${serverId}/discord-bot`, 'PUT', body);
        if (!res.ok) return;
        const { roleIds, userIds } = res.data.access;
        botRoles.value = roleIds.join('\n');
        botUsers.value = userIds.join('\n');
        syncChips();
        cleanBot();
        toast(
          roleIds.length + userIds.length
            ? 'Saved. It counts from the next command on.'
            : 'Saved. Nobody can use the bot on this server.'
        );
      });
    });
  }

  // ---- Invite ----
  const addrSelect = document.getElementById('ig-addr');
  const hostInput = document.getElementById('ig-host');
  const textEl = document.getElementById('ig-invite-text');

  function chosenHost() {
    if (!addrSelect) return '';
    if (addrSelect.value === '__custom') return hostInput.value.trim();
    return addrSelect.value;
  }

  function renderInviteText() {
    const host = chosenHost();
    if (!host || !textEl) return;
    textEl.textContent = String(invite.inviteText || '').replace(/^Address: .*$/m, `Address: ${host}`);
  }

  addrSelect?.addEventListener('change', () => {
    hostInput.classList.toggle('hidden', addrSelect.value !== '__custom');
    renderInviteText();
  });
  hostInput?.addEventListener('input', renderInviteText);

  document.getElementById('ig-copy-invite')?.addEventListener('click', () => {
    if (addrSelect?.value === '__custom' && !hostInput.value.trim()) {
      showErrors(root, { 'ig-host': 'Enter the address first.' });
      return;
    }
    copy(textEl.textContent, 'Invite text copied. Paste it to your friends.');
  });

  document.getElementById('ig-mrpack')?.addEventListener('click', (e) => {
    const btn = e.currentTarget;
    const host = chosenHost();
    if (!host) {
      showErrors(root, { 'ig-host': 'Enter the address first. It gets built into the pack.' });
      return;
    }
    toast('Building the client modpack…', { kind: 'info' });
    // Navigation download - the browser gives no completion event, so show
    // busy for the server-side build window and release after a beat.
    const restore = setBusy(btn, 'Building…');
    setTimeout(restore, 8000);
    location.href = `/api/servers/${serverId}/integrations/invite/modpack.mrpack?host=${encodeURIComponent(host)}`;
  });

  // ---- Status page ----
  document.getElementById('ig-sp-save')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const enabled = document.getElementById('ig-sp-enabled').checked;
    const slug = document.getElementById('ig-sp-slug').value.trim();
    // An address is only needed to turn the page on: off must work for a page that never had one.
    const slugField = document.getElementById('ig-sp-slug');
    if (enabled && !slug) {
      showErrors(root, { 'ig-sp-slug': 'Pick an address for the page.' });
      return;
    }
    if (enabled && !checkFields(slugField.closest('.card'))) return;
    const body = { enabled };
    if (/^[a-z0-9-]{3,40}$/.test(slug)) body.slug = slug;
    await withBusy(btn, 'Saving…', async () => {
      const res = await api(`/api/servers/${serverId}/integrations/status-page`, 'POST', body, { field: slugField });
      if (res.ok) {
        toast(res.data.statusPage.enabled ? `Status page live at /status/${slug}.` : 'Status page turned off.');
        cleanSp();
        setTimeout(() => location.reload(), 900);
      }
    });
  });

  document.getElementById('ig-sp-copy')?.addEventListener('click', () => {
    const link = document.getElementById('ig-sp-link');
    if (link) copy(new URL(link.getAttribute('href'), location.origin).href, 'Status page link copied.');
  });
}

async function copy(text, message) {
  // copyText's last-resort fallback shows its own "copy manually" modal, so a
  // false return needs no extra toast - but a missing global must not throw.
  if (window.CD?.copyText && (await window.CD.copyText(text))) toast(message);
}

/** `field`: where a value the panel refused is explained; without one it is a toast. */
async function api(url, method, body, { field = null } = {}) {
  try {
    const res = await fetch(url, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) {
      if (field && data.error && [400, 409].includes(res.status)) {
        fieldError(field, data.error);
        field.focus();
        return { ok: false, data };
      }
      toast(data.error || friendlyError(res, { action: 'save that integration' }), { kind: 'error', timeout: 8000 });
      return { ok: false, data };
    }
    return { ok: true, data };
  } catch {
    toast(friendlyError(null, { action: 'save that integration' }), { kind: 'error' });
    return { ok: false };
  }
}
