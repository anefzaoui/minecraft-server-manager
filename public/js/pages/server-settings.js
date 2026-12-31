// Server Settings tab: collect fields, PATCH the server, surface recreate flag,
// live heap/container headroom feedback, blueprint export/clone, icon upload.
import { toast } from '../lib/toast.js';
import { friendlyError } from '../lib/errors.js';
import { openModal } from '../lib/modal.js';
import { runTask } from '../lib/progress.js';
import { attachMotdEditor, toSectionCodes } from '../lib/motd.js';
import { setBusy } from '../lib/loading.js';
import { reveal } from '../lib/motion.js';
import { checkFields } from '../lib/forms.js';
import { initDockerSettings } from '../lib/dockerSettings.js';
import { wireCatalogConflicts } from '../lib/catalogConflicts.js';
import { escapeHtml } from '../lib/format.js';
import { changePackVersion } from '../lib/packVersion.js';
import { renderedValue, mergeEnvChanges, changedKeys, fitRange } from '../lib/settingsChanges.js';
import { memoryHint } from '../lib/memoryHint.js';

const root = document.querySelector('[data-settings-server]');
if (root) init(root.dataset.settingsServer);

function init(serverId) {
  // Browsers put form values back when a page reloads (Firefox even after the
  // location.reload() every save here ends with), matching each control by its
  // position on the page. The controls here move between loads (the header's
  // Start, Stop and Apply Changes buttons come and go), so a value could land
  // in another setting: a CPU count in a memory slider, the view distance in
  // the world border (#113). So each control starts from what the server
  // rendered (and the markup asks the browser not to keep them: autocomplete="off").
  resetToRendered(root);

  let icon = root.dataset.settingsIcon;
  let accent = root.dataset.settingsAccent;
  const tags = new Set(JSON.parse(root.dataset.settingsTags || '[]'));

  // ---- Advanced Docker settings: name, network, extra ports/binds ----
  const initialDocker = {
    containerName: root.dataset.settingsDockerName || '',
    networkName: root.dataset.settingsDockerNetwork || '',
    extraPorts: JSON.parse(root.dataset.settingsDockerPorts || '[]'),
    extraBinds: JSON.parse(root.dataset.settingsDockerBinds || '[]'),
  };
  const dockerSettings = initDockerSettings(
    {
      name: 'st-docker-name',
      network: 'st-docker-network',
      ports: 'st-docker-ports',
      portOffers: 'st-docker-port-offers',
      binds: 'st-docker-binds',
      portAdd: 'st-docker-port-add',
      bindAdd: 'st-docker-bind-add',
      previewBtn: 'st-docker-preview',
    },
    { needed: JSON.parse(root.dataset.settingsModPorts || '[]') }
  );
  dockerSettings.seed(initialDocker);
  // A port on both TCP and UDP shows as one row, so compare with what the rows read as.
  const shownPorts = dockerSettings.collectOverrides({ forUpdate: true }).extraPorts;
  dockerSettings.openPreview(async () => {
    const res = await fetch(`/api/servers/${serverId}/docker-spec`);
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || friendlyError(res, { action: 'build the preview' }));
    return data.yaml;
  });

  // ---- dirty tracking: Save always works, but Discard/leave now warn instead
  // of silently dropping edits ----
  let dirty = false;
  let counting = 0;
  const markDirty = (e) => {
    if (e?.target.id === 'st-search') return; // finding a setting changes none
    dirty = true;
    clearTimeout(counting);
    counting = setTimeout(countChanges, 0);
  };
  root.addEventListener('input', markDirty);
  root.addEventListener('change', markDirty);
  window.addEventListener('beforeunload', (e) => {
    if (dirty) e.preventDefault(); // the browser's own unsaved-changes prompt
  });

  // Visual MOTD editor (shared lib)
  const motdInput = document.getElementById('st-motd');
  if (motdInput) {
    attachMotdEditor(motdInput, {
      preview: document.getElementById('st-motd-preview'),
      getName: () => document.getElementById('st-name')?.value.trim() || 'My Server',
    });
  }

  // ---- Advanced settings (full field catalog, same controls as the wizard) ----
  // Pre-fill every control with the server's ACTUAL current value (falling
  // back to the catalog default) - the wizard never needs this since it
  // starts blank, but here each field represents something really configured.
  const advPanel = document.getElementById('st-advanced');
  const catalogControls = advPanel
    ? [...advPanel.querySelectorAll('[data-catalog-key][data-catalog-scope="env"]')]
    : [];
  {
    const currentEnv = parseSettingsEnv();
    for (const el of catalogControls) {
      const value = renderedValue(
        { type: el.dataset.catalogType, default: el.dataset.catalogDefault },
        currentEnv,
        el.dataset.catalogKey
      );
      if (el.dataset.catalogType === 'boolean') el.checked = value === 'true';
      else if (el.dataset.catalogType !== 'enum' || value) el.value = value;
    }
  }
  // What every field read when the page loaded: Save sends only what differs
  // from it. Taken before the conflict check below, so a pair it turns off on
  // load (and says so) is saved like any other change.
  const initialEnvFields = readEnvFields();
  if (advPanel) wireCatalogConflicts(advPanel, { toast });
  wireSleep();

  // Sleep When Empty is the image's auto-stop plus waking up again. The auto-stop
  // has its own switch further down, so the two follow each other, and say so.
  function wireSleep() {
    const sleep = document.getElementById('st-wakeonjoin');
    const autoStop = advPanel?.querySelector('[data-catalog-key="ENABLE_AUTOSTOP"]');
    if (!sleep || !autoStop) return;
    const showHelp = () => reveal(document.getElementById('st-wake-help'), sleep.checked);
    sleep.addEventListener('change', () => {
      showHelp();
      if (autoStop.checked === sleep.checked) return;
      autoStop.checked = sleep.checked;
      autoStop.dispatchEvent(new Event('change', { bubbles: true })); // turns auto-pause off, and says so
    });
    autoStop.addEventListener('change', () => {
      if (autoStop.checked || !sleep.checked) return;
      sleep.checked = false;
      showHelp();
      toast('Sleep When Empty is off too. It needs the auto-stop.');
    });
  }

  function parseSettingsEnv() {
    try {
      return JSON.parse(root.dataset.settingsEnv || '{}');
    } catch {
      return {};
    }
  }

  // MOTD, the Initial heap and every advanced field, as the env values they
  // stand for. An emptied field reads as '' (its key is removed on save).
  function readEnvFields() {
    const out = {};
    if (motdInput) out.MOTD = { type: 'text', value: toSectionCodes(motdInput.value) };
    for (const el of catalogControls) {
      out[el.dataset.catalogKey] =
        el.dataset.catalogType === 'boolean'
          ? { type: 'boolean', value: el.checked ? 'true' : 'false' }
          : { type: el.dataset.catalogType, value: el.value.trim() };
    }
    // The Resources card's Initial heap is INIT_MEMORY in MB.
    const initHeap = document.getElementById('st-initheap');
    if (initHeap) {
      const v = initHeap.value.trim();
      out.INIT_MEMORY = { type: 'number', value: v ? String(Number(v)) : '' };
    }
    return out;
  }

  // Icon + accent pickers - selection lives in aria-pressed; .swatch CSS
  // draws the theme-aware ring, so JS only flips the attribute.
  bindPicker('[data-pick-icon]', (btn) => {
    icon = btn.dataset.pickIcon;
  });
  bindPicker('[data-pick-accent]', (btn) => {
    accent = btn.dataset.pickAccent;
    applyIconAccent();
  });

  // Icon swatches sit on a plate colored to match the chosen accent - keep
  // every swatch (not just the selected one) in sync so switching accents
  // previews live, matching how the icon actually renders once picked.
  function applyIconAccent() {
    root.querySelectorAll('[data-pick-icon]').forEach((btn) => {
      btn.style.background = accent;
    });
  }

  function bindPicker(selector, onPick) {
    const buttons = [...root.querySelectorAll(selector)];
    for (const btn of buttons) {
      btn.addEventListener('click', () => {
        buttons.forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
        onPick(btn);
        markDirty();
      });
    }
  }

  // A custom accent (set via API) matches no preset - give it its own selected
  // swatch so the current choice is always visible.
  (() => {
    const picker = document.getElementById('st-accent-picker');
    if (!picker) return;
    const preset = picker.querySelector(`[data-pick-accent="${CSS.escape(accent)}"]`);
    if (preset) {
      preset.setAttribute('aria-pressed', 'true');
    } else if (accent) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'swatch size-9';
      btn.style.background = accent;
      btn.dataset.pickAccent = accent;
      btn.dataset.tip = 'Current (custom)';
      btn.setAttribute('aria-pressed', 'true');
      picker.prepend(btn);
      btn.addEventListener('click', () => {
        picker.querySelectorAll('[data-pick-accent]').forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
        accent = btn.dataset.pickAccent;
        markDirty();
      });
    }
  })();

  // Tag chips
  const tagInput = document.getElementById('st-tag-input');
  const tagWrap = document.getElementById('st-tags');
  function renderTags() {
    tagWrap.querySelectorAll('[data-tag]').forEach((el) => el.remove());
    for (const t of tags) {
      const chip = document.createElement('span');
      chip.className = 'chip';
      chip.dataset.tag = t;
      // A real icon button with a focus ring, not a bare few-pixel "✕" glyph.
      chip.innerHTML = `${escapeHtml(t)} <button type="button" data-edit-only class="icon-btn -mr-1 size-4 rounded-sm hover:text-danger" aria-label="Remove tag ${escapeHtml(t)}">
        <svg class="icon size-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg></button>`;
      chip.querySelector('button').addEventListener('click', () => {
        tags.delete(t);
        renderTags();
        markDirty();
      });
      tagWrap.insertBefore(chip, tagInput);
    }
  }
  const typedTag = () => tagInput?.value.trim().toLowerCase() || '';
  /** What stands in the field becomes a tag: with Enter, on leaving the field, and when the form is saved. */
  function takeTypedTag() {
    if (!typedTag()) return;
    tags.add(typedTag());
    tagInput.value = '';
    renderTags();
  }
  tagInput?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || !typedTag()) return;
    takeTypedTag();
    e.preventDefault();
  });
  tagInput?.addEventListener('change', takeTypedTag);
  renderTags();

  // The tab's own fields as the page loaded them; Save sends only the ones
  // that differ (the env fields have initialEnvFields above).
  const initialFields = readFields();
  function readFields() {
    const value = (id) => document.getElementById(id)?.value ?? '';
    const checked = (id) => String(document.getElementById(id)?.checked ?? '');
    return {
      name: value('st-name').trim(),
      description: value('st-desc'),
      notes: value('st-notes'),
      icon: icon || '',
      accent: accent || '',
      tags: JSON.stringify([...new Set([...tags, typedTag()])].filter(Boolean)), // typed counts already
      heapMb: value('st-heap'),
      containerMemoryMb: value('st-cmem'),
      cpus: value('st-cpu').trim(),
      diskQuotaGb: value('st-quota').trim(),
      updatePolicy: root.querySelector('input[name="up"]:checked')?.value || '',
      modUpdatePolicy: root.querySelector('input[name="up-mods"]:checked')?.value || '',
      autoStart: checked('st-autostart'),
      autoRestart: checked('st-autorestart'),
      wakeOnJoin: checked('st-wakeonjoin'),
      quotaStrict: checked('st-quota-strict'),
    };
  }

  // How much would be saved, next to the buttons. A value put back doesn't count.
  function countChanges() {
    let n = changedKeys(initialFields, readFields()).length;
    n += mergeEnvChanges(parseSettingsEnv(), initialEnvFields, readEnvFields()).changed.length;
    if (document.getElementById('st-docker-name')) {
      const now = dockerSettings.collectOverrides({ forUpdate: true });
      const was = { ...initialDocker, extraPorts: shownPorts };
      n += Object.keys(was).filter((key) => JSON.stringify(now[key]) !== JSON.stringify(was[key])).length;
      if (dockerSettings.halfFilled()) n = Math.max(n, 1); // typed, but not a whole row yet
    }
    dirty = n > 0;
    const status = document.getElementById('st-status');
    if (status) status.textContent = n ? `${n} unsaved ${n === 1 ? 'change' : 'changes'}.` : '';
  }

  // ---- Find one of the many advanced settings ----
  const search = document.getElementById('st-search');
  const sections = [...root.querySelectorAll('[data-st-section]')];
  search?.addEventListener('input', () => {
    const words = search.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    let shown = 0;
    for (const section of sections) {
      let hits = 0;
      for (const field of section.lastElementChild.children) {
        const text = field.textContent.toLowerCase();
        field.hidden = !words.every((w) => text.includes(w));
        if (!field.hidden) hits += 1;
      }
      section.hidden = !hits;
      // A search opens what it found; without one, only what it opened closes again.
      if (words.length && !section.open) {
        section.open = true;
        section.dataset.opened = '';
      } else if (!words.length && 'opened' in section.dataset) {
        section.open = false;
        delete section.dataset.opened;
      }
      shown += hits;
    }
    document.getElementById('st-search-empty').hidden = shown > 0;
  });
  // A setting that is wrong shows, whatever was searched for.
  root.addEventListener('msm:uncover', () => {
    if (!search?.value) return;
    search.value = '';
    search.dispatchEvent(new Event('input', { bubbles: true }));
  });

  // ------------------------------------------------- live headroom feedback
  const heapEl = document.getElementById('st-heap');
  const cmemEl = document.getElementById('st-cmem');
  const headroomBox = document.getElementById('st-headroom');
  const HEADROOM_LOOK = {
    danger: 'border-danger/40 bg-redstone-500/10 text-danger',
    warn: 'border-warn/40 bg-gold-500/10 text-warn',
    ok: 'border-ok/40 bg-grass-500/10 text-ok',
  };
  function updateHeadroom() {
    if (!heapEl || !cmemEl || !headroomBox) return;
    const { kind, text } = memoryHint({
      heapMb: Number(heapEl.value),
      limitMb: Number(cmemEl.value),
      minRoomMb: Number(headroomBox.dataset.minRoom),
    });
    headroomBox.className = `rounded-md border p-2.5 text-xs ${HEADROOM_LOOK[kind]}`;
    headroomBox.textContent = text;
  }
  heapEl?.addEventListener('input', updateHeadroom);
  cmemEl?.addEventListener('input', updateHeadroom);
  updateHeadroom();

  // ------------------------------------------------- game port, Bedrock port
  const portCards = {
    game: {
      field: 'st-port',
      url: 'port',
      suggested: (data) => data.ports.game,
      free: (data) => `Port ${data.port} is free. RCON will use ${data.rcon}.`,
      range: 'a game port',
      taken: (data) => `Port ${data.port} or its RCON port ${data.rcon} is already in use. Pick another.`,
      next: (port, data) => `Port ${port} is free. RCON will use ${data.ports.rcon}. Save to switch.`,
      confirm: (port) => `Restart now to move players to port ${port}?`,
      rejoin: 'can rejoin on the new port',
      changed: (port) => `Port changed to ${port}.`,
      still: (current) => `The server is still on port ${current}.`,
    },
    bedrock: {
      field: 'st-bedrock-port',
      url: 'bedrock-port',
      suggested: (data) => data.port,
      free: (data) => `Port ${data.port} is free on TCP and UDP.`,
      range: 'a Bedrock port',
      taken: (data) =>
        ({
          reserved: `The server uses port ${data.port} for something else. Pick another.`,
          extra: `Port ${data.port} is already in one of this server's extra port rows. Change that row first, or pick another.`,
        })[data.reason] || `Port ${data.port} is already in use on TCP or UDP. Pick another.`,
      next: (port) => `Port ${port} is free on TCP and UDP. Save to use it.`,
      confirm: (port) =>
        port === null ? 'Restart now to remove the Bedrock port?' : `Restart now to open Bedrock port ${port}?`,
      rejoin: 'can rejoin',
      changed: (port) => (port === null ? 'Bedrock port removed.' : `Bedrock port ${port} is set.`),
      still: (current) =>
        current === null ? 'The server still has no Bedrock port.' : `The Bedrock port is still ${current}.`,
    },
  };
  for (const card of root.querySelectorAll('[data-port-card]')) initPortCard(card, portCards[card.dataset.portCard]);

  // Self-contained (own check, "next free" and Save), and kept out of the
  // tab-wide dirty tracking. A change applies at once: a running server is
  // restarted on the new port (asked first), a stopped one gets a new
  // container on it.
  function initPortCard(card, words) {
    const input = document.getElementById(words.field);
    const help = document.getElementById(`${words.field}-help`);
    const nextBtn = document.getElementById(`${words.field}-next`);
    const saveBtn = document.getElementById(`${words.field}-save`);
    const removeBtn = document.getElementById(`${words.field}-remove`);
    const api = `/api/servers/${serverId}/${words.url}`;
    const shown = card.dataset.portCurrent;
    const current = shown ? Number(shown) : null; // live: what players reach now, null for none
    const running = 'portRunning' in card.dataset; // as the page saw it; the API checks Docker
    const defaultHelp = help.textContent;
    const setHelp = (text, cls = '') => {
      help.textContent = text;
      help.className = `help ${cls}`;
    };
    let leaving = false; // a save is reloading the page: don't warn
    for (const type of ['input', 'change']) card.addEventListener(type, (e) => e.stopPropagation());
    window.addEventListener('beforeunload', (e) => {
      if (!leaving && input.value.trim() !== shown) e.preventDefault();
    });
    const reload = (delayMs = 900) => {
      leaving = true;
      setTimeout(() => location.reload(), delayMs);
    };
    const typed = () => (input.value.trim() === '' ? NaN : Number(input.value));

    // A check answers only if nothing newer (more typing, Next Free, a save)
    // has spoken since it started - a late one must not overwrite a save's
    // outcome on the help line.
    let timer;
    let checkSeq = 0;
    const cancelChecks = () => {
      clearTimeout(timer);
      checkSeq += 1;
    };
    input.addEventListener('input', () => {
      cancelChecks();
      timer = setTimeout(check, 400);
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        saveBtn.click();
      }
    });
    async function check() {
      const seq = checkSeq;
      const port = typed();
      if (input.value.trim() === shown) return setHelp(defaultHelp);
      if (!Number.isInteger(port)) return setHelp('Enter a whole number.', 'text-danger');
      try {
        const res = await fetch(`${api}/check?port=${port}`);
        const data = await res.json();
        if (seq !== checkSeq) return; // superseded - stale
        if (!res.ok || !data.ok) throw new Error(data.error);
        if (data.free) setHelp(words.free(data), 'text-ok');
        else if (data.reason === 'range')
          setHelp(`Pick ${words.range} from ${data.min} to ${data.max}.`, 'text-danger');
        else setHelp(words.taken(data), 'text-danger');
      } catch {
        if (seq !== checkSeq) return;
        setHelp('Could not check the port right now.', 'text-ink-faint');
      }
    }

    nextBtn.addEventListener('click', async () => {
      const restore = setBusy(nextBtn, 'Finding…');
      try {
        const res = await fetch(`${api}/suggest`);
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) {
          toast(data.error || friendlyError(res, { action: 'find a free port' }), { kind: 'error', timeout: 8000 });
          return;
        }
        cancelChecks();
        const next = words.suggested(data);
        input.value = String(next);
        if (next === current) setHelp(`This server already uses the lowest free port, ${current}.`, 'text-ok');
        else setHelp(words.next(next, data), 'text-ok');
      } catch {
        toast(friendlyError(null, { action: 'find a free port' }), { kind: 'error' });
      } finally {
        restore();
      }
    });

    saveBtn.addEventListener('click', () => save(typed()));
    removeBtn?.addEventListener('click', () => remove());

    async function remove() {
      if (!running) {
        const { confirmDialog } = await import('../lib/confirm.js');
        const sure = await confirmDialog({
          title: `Remove Bedrock port ${current}?`,
          message: 'Bedrock players can no longer join this server. You can add a port again at any time.',
          confirmLabel: 'Remove Port',
        });
        if (!sure) return;
      }
      await save(null);
    }

    /** Ask before a restart; false when the person says no. */
    async function confirmRestart(port) {
      const { confirmDialog } = await import('../lib/confirm.js');
      return confirmDialog({
        title: words.confirm(port),
        message: `The world is saved first. Anyone online is disconnected and ${words.rejoin} once the server is back up, usually within a minute.${port === null ? ' Bedrock players can no longer join.' : ''}`,
        confirmLabel: 'Restart Now',
      });
    }

    async function putPort(port, restart) {
      try {
        const res = await fetch(api, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ port, restart }),
        });
        return { res, data: await res.json().catch(() => ({})) };
      } catch {
        return { res: null, data: {} };
      }
    }

    // Applied at once. A running server is restarted on the new port only once
    // the person agreed (the API insists on `restart: true` for a server Docker
    // reports running, so a page that thought it stopped asks then). If the
    // restart can't bind the new port, the API puts it back on the old one.
    // `null` takes the port away.
    async function save(port) {
      cancelChecks();
      if (port === current) {
        toast(`The server already uses port ${port}.`, { kind: 'info' });
        return;
      }
      if (port !== null && !Number.isInteger(port)) {
        setHelp('Enter a whole number.', 'text-danger');
        return;
      }
      let restart = false;
      if (running) {
        if (!(await confirmRestart(port))) return;
        restart = true;
      }
      const busyBtn = port === null ? removeBtn : saveBtn;
      const others = [nextBtn, saveBtn, removeBtn].filter((b) => b && b !== busyBtn);
      const lock = (on) => {
        for (const b of others) b.disabled = on;
      };
      const restore = setBusy(busyBtn, restart ? 'Restarting…' : 'Saving…');
      lock(true);
      let { res, data } = await putPort(port, restart);
      if (res && res.status === 409 && data.code === 'NEEDS_CONFIRM') {
        // It is running after all: ask, then go again.
        restore();
        if (!(await confirmRestart(port))) {
          lock(false);
          return;
        }
        setBusy(busyBtn, 'Restarting…');
        ({ res, data } = await putPort(port, true));
      }
      if (res && res.ok && data.ok) {
        toast(`${words.changed(port)} ${data.restarted ? 'The server restarted.' : 'The server stays stopped.'}`);
        reload();
        return;
      }
      // Nothing changed: the server is still on its old port (the API puts it back
      // if the restart failed). Stay on the page so the reason stays readable.
      restore();
      lock(false);
      if (!res || !('ok' in data)) {
        // No answer from the panel itself (a proxy timing out on this long
        // request, say): the change may still have gone through, so show where
        // the server really is. Any panel answer - 5xx included, like "that port
        // is already in use" - is definite and shown below.
        toast("Couldn't confirm the result. Reloading to show where the server is now.", { kind: 'error' });
        reload();
        return;
      }
      toast(data.error || friendlyError(res, { action: 'change the port' }), { kind: 'error', timeout: 12000 });
      if (restart && res.status >= 500) {
        // It failed after the server was stopped. The panel tried to put it back
        // on its old port, but that can fail too and leave it stopped: reload
        // once the reason has been read. The server's history keeps the reason.
        setHelp('Reloading to show whether the server is running again…', 'text-warn');
        reload(6000);
        return;
      }
      setHelp(
        data.code === 'PENDING_CHANGES'
          ? 'Use Apply Changes at the top of the page first, then save the port again.'
          : words.still(current),
        'text-warn'
      );
    }
  }

  // ------------------------------------------------------------ icon upload
  const iconUploadBtn = document.getElementById('st-icon-upload');
  iconUploadBtn?.addEventListener('click', () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/png,image/svg+xml,image/jpeg,image/webp';
    input.addEventListener('change', async () => {
      const file = input.files && input.files[0];
      if (!file) return;
      if (file.size > 1024 * 1024) {
        toast('Icon must be 1 MB or smaller.', { kind: 'error' });
        return;
      }
      const form = new FormData();
      form.append('icon', file);
      const restore = setBusy(iconUploadBtn, 'Uploading…');
      try {
        const res = await fetch(`/api/servers/${serverId}/icon`, { method: 'POST', body: form });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.ok === false) {
          toast(data.error || friendlyError(res, { action: 'upload that icon' }), { kind: 'error', timeout: 8000 });
          return;
        }
        toast('Custom icon uploaded.');
        setTimeout(() => location.reload(), 700);
      } catch {
        toast(friendlyError(null, { action: 'upload that icon' }), { kind: 'error' });
      } finally {
        restore();
      }
    });
    input.click();
  });

  // ------------------------------------------------------- blueprint export
  document.getElementById('st-export-bp')?.addEventListener('click', () => {
    const content = document.createElement('div');
    content.className = 'space-y-3 text-sm';
    content.innerHTML = `
      <p class="text-xs text-ink-faint">Saves this server's setup as a reusable blueprint in the library.</p>
      <label class="flex cursor-pointer items-center gap-2"><input type="checkbox" class="msm-check" data-f="config" checked> Include Config Directories</label>
      <label class="flex cursor-pointer items-center gap-2"><input type="checkbox" class="msm-check" data-f="embed"> Embed custom mod files in the archive <span class="text-xs text-ink-faint">(bigger file, fully portable)</span></label>
      <label class="flex cursor-pointer items-center gap-2"><input type="checkbox" class="msm-check" data-f="world"> Include the Active World <span class="text-xs text-ink-faint">(can be large)</span></label>`;
    openModal({
      title: 'Export as Blueprint',
      content,
      size: 'sm',
      actions: [
        { label: 'Cancel', kind: 'ghost' },
        {
          label: 'Export Blueprint',
          kind: 'primary',
          busyLabel: 'Exporting…',
          onClick: async ({ body }) => {
            const checked = (k) => body.querySelector(`[data-f="${k}"]`).checked;
            try {
              const data = await postJson('/api/blueprints/export', {
                serverId,
                includeConfig: checked('config'),
                embedFiles: checked('embed'),
                includeWorld: checked('world'),
              });
              const bp = data.blueprint || {};
              offerDownload(bp);
            } catch (err) {
              toast(err.message, { kind: 'error', timeout: 8000 });
              return false;
            }
          },
        },
      ],
    });
  });

  function offerDownload(bp) {
    const content = document.createElement('div');
    content.className = 'space-y-3 text-sm';
    content.innerHTML = `
      <p>Blueprint <b data-bp-name></b> saved to the library.</p>
      <a class="btn btn-primary" data-bp-dl>Download .zip</a>
      <p class="text-xs text-ink-faint">Also available any time on the <a class="text-link hover:underline" href="/blueprints">Blueprints page</a>.</p>`;
    content.querySelector('[data-bp-name]').textContent = bp.name || 'exported';
    content.querySelector('[data-bp-dl]').href = `/api/blueprints/${encodeURIComponent(bp.id)}/download`;
    openModal({ title: 'Blueprint Exported', content, size: 'sm', actions: [{ label: 'Done', kind: 'ghost' }] });
  }

  // ------------------------------------------------------------------ clone
  document.getElementById('st-clone')?.addEventListener('click', async () => {
    const content = document.createElement('div');
    content.className = 'space-y-3 text-sm';
    content.innerHTML = `
      <p class="text-xs text-ink-faint">Creates a copy of this server with its own ports. It exports a blueprint and imports it as a new server.</p>
      <label class="flex cursor-pointer items-center gap-2"><input type="checkbox" class="msm-check" data-f="world"> Also Copy the Active World</label>`;
    openModal({
      title: 'Clone Server',
      content,
      size: 'sm',
      actions: [
        { label: 'Cancel', kind: 'ghost' },
        {
          label: 'Clone',
          kind: 'primary',
          onClick: ({ body }) => {
            cloneServer(body.querySelector('[data-f="world"]').checked);
          },
        },
      ],
    });
  });

  function cloneServer(includeWorld) {
    // The clone route may respond synchronously ({server}) or with a task id
    // ({taskId}) once the task infrastructure lands - handle both.
    const DIRECT = Symbol('direct');
    let direct = null;
    runTask({
      title: 'Cloning server…',
      start: async () => {
        const data = await postJson('/api/blueprints/clone', { serverId, includeWorld });
        if (data.taskId) return data.taskId;
        direct = data;
        throw DIRECT;
      },
    })
      .then((result) => {
        finishClone(result && result.server ? result.server.id : result && result.serverId);
      })
      .catch((err) => {
        if (err === DIRECT) {
          finishClone(direct.server && direct.server.id);
          return;
        }
        if (err.dismissed) return; // progress hidden - the task tray takes over
        toast(err.message || 'That server could not be cloned. Please try again.', { kind: 'error', timeout: 9000 });
      });
  }

  function finishClone(newId) {
    toast('Server cloned.');
    setTimeout(() => {
      location.href = newId ? `/servers/${newId}` : '/';
    }, 700);
  }

  // ---------------------------------------------------------------- discard
  document.getElementById('st-discard')?.addEventListener('click', async () => {
    if (dirty) {
      const { confirmDialog } = await import('../lib/confirm.js');
      const ok = await confirmDialog({
        title: 'Discard changes?',
        message: 'Everything you have edited on this tab since the last save will be lost.',
        confirmLabel: 'Discard',
        danger: true,
      });
      if (!ok) return;
    }
    dirty = false;
    location.reload();
  });

  async function postJson(url, body) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false)
      throw new Error(data.error || friendlyError(res, { action: 'complete that action' }));
    return data;
  }

  const UNITS = { heapMb: ' MB', containerMemoryMb: ' MB', diskQuotaGb: ' GB' };

  // One labelled before → after row per change, then confirm/cancel. Built with
  // DOM nodes (never innerHTML) so a field value can't smuggle markup in.
  function confirmSummary(preview) {
    return new Promise((resolve) => {
      const list = document.createElement('div');
      list.className = 'divide-y divide-line';
      for (const c of preview.changes) {
        const row = document.createElement('div');
        row.className = 'py-2.5 text-sm';
        const label = document.createElement('div');
        label.className = 'font-medium';
        label.textContent = c.label;
        row.append(label);
        const value = document.createElement('div');
        value.className = 'break-words font-mono text-xs text-ink-faint';
        if (Array.isArray(c.before) || Array.isArray(c.after)) {
          const added = (c.after || []).filter((x) => !(c.before || []).includes(x));
          const removed = (c.before || []).filter((x) => !(c.after || []).includes(x));
          const parts = [];
          if (added.length) parts.push(`Added: ${added.join(', ')}`);
          if (removed.length) parts.push(`Removed: ${removed.join(', ')}`);
          value.textContent = parts.join('   ');
        } else {
          const human = (v) => {
            if (typeof v === 'boolean') return v ? 'On' : 'Off';
            return v === null || v === undefined || v === '' ? 'not set' : `${v}${UNITS[c.key] || ''}`;
          };
          value.textContent = `${human(c.before)} → ${human(c.after)}`;
        }
        row.append(value);
        list.append(row);
      }
      const content = document.createElement('div');
      const intro = document.createElement('p');
      intro.className = 'mb-3 text-sm text-ink-soft';
      intro.textContent = 'Review the changes before they are saved.';
      content.append(intro);
      content.append(list);
      if (preview.warning) {
        const warning = document.createElement('p');
        warning.className = 'notice notice-warn mt-3 text-xs';
        warning.textContent = preview.warning;
        content.append(warning);
      }
      if (preview.needsRecreate) {
        const notice = document.createElement('div');
        notice.className = 'notice notice-warn mt-3';
        notice.textContent = 'These changes take effect after you click Apply Changes, which rebuilds the server.';
        content.append(notice);
      }
      openModal({
        title: 'Save Changes',
        content,
        actions: [
          { label: 'Cancel', kind: 'ghost' },
          { label: 'Save Changes', kind: 'primary', busyLabel: 'Saving…', onClick: () => resolve(true) },
        ],
        onClose: () => resolve(false),
      });
    });
  }

  document.getElementById('st-save')?.addEventListener('click', async (e) => {
    const saveBtn = e.currentTarget; // capture before await - currentTarget is null afterwards
    takeTypedTag();
    if (!checkFields(root, { editedOnly: true })) return;
    // Only what changed since the page loaded is sent: an untouched control
    // never rewrites its setting, whatever it shows (#113).
    const now = readFields();
    const changed = new Set(changedKeys(initialFields, now));
    /** @type {Record<string, unknown>} */
    const body = {};
    for (const key of ['name', 'description', 'notes', 'icon', 'accent', 'updatePolicy', 'modUpdatePolicy']) {
      if (changed.has(key)) body[key] = now[key];
    }
    // While nobody has chosen a policy for mods, it follows the other one. Keep
    // what the card shows for them when only the other one moves.
    if (body.updatePolicy && document.querySelector('#update-policy[data-mods-follow]')) {
      const wouldBe = body.updatePolicy === 'manual' ? 'manual' : 'notify';
      if (now.modUpdatePolicy !== wouldBe) body.modUpdatePolicy = now.modUpdatePolicy;
    }
    if (changed.has('tags')) body.tags = [...tags];
    for (const key of ['autoStart', 'autoRestart', 'quotaStrict', 'wakeOnJoin']) {
      if (changed.has(key)) body[key] = now[key] === 'true';
    }
    // The heap and the container limit go together, since the API checks one
    // against the other; the one left alone goes as the server has it, not as
    // its slider rounded it to a step.
    if (changed.has('heapMb') || changed.has('containerMemoryMb')) {
      body.heapMb = Number(changed.has('heapMb') ? now.heapMb : renderedAttr('st-heap'));
      body.containerMemoryMb = Number(
        changed.has('containerMemoryMb') ? now.containerMemoryMb : renderedAttr('st-cmem')
      );
    }
    // An explicit "0" is a real value (no CPU limit, quota off).
    if (changed.has('cpus') && now.cpus !== '') body.cpus = Number(now.cpus);
    if (changed.has('diskQuotaGb') && now.diskQuotaGb !== '') body.diskQuotaGb = Number(now.diskQuotaGb);
    // Docker settings: only send a field that actually changed from what the
    // server rendered. Sending all 4 unconditionally would run the (Docker-
    // socket-hitting) validateOverrides check on every unrelated save - e.g. a
    // Docker hiccup would then block renaming the server, not just changing
    // its container settings. The card is admin-only markup: when absent,
    // collectOverrides would read every field as cleared and an unrelated save
    // would wipe (well, 403 on) the server's stored overrides - skip entirely.
    const half = document.getElementById('st-docker-name') && dockerSettings.halfFilled();
    if (half) {
      toast(half, { kind: 'error', timeout: 8000 });
      return;
    }
    if (document.getElementById('st-docker-name')) {
      const nowDocker = dockerSettings.collectOverrides({ forUpdate: true });
      if (nowDocker.containerName !== initialDocker.containerName) body.containerName = nowDocker.containerName;
      if (nowDocker.networkName !== initialDocker.networkName) body.networkName = nowDocker.networkName;
      if (JSON.stringify(nowDocker.extraPorts) !== JSON.stringify(shownPorts)) {
        body.extraPorts = nowDocker.extraPorts;
      }
      if (JSON.stringify(nowDocker.extraBinds) !== JSON.stringify(initialDocker.extraBinds)) {
        body.extraBinds = nowDocker.extraBinds;
      }
    }
    // MOTD, the Initial heap and every advanced field live in env: the changed
    // ones are merged over the server's current env (from the data island), and
    // env is sent only when one of them changed. An emptied field removes its
    // key, which puts that setting back to its default.
    {
      const { env, changed: envChanged } = mergeEnvChanges(parseSettingsEnv(), initialEnvFields, readEnvFields());
      if (envChanged.length) body.env = env;
    }
    // ---- Save confirmation ----------------------------------------------
    // Ask the server which fields will actually change (same diff the PATCH
    // applies, expanded per-key server-side) and show it before sending.
    const busyCheck = setBusy(saveBtn, 'Checking…');
    let preview;
    try {
      preview = await postJson(`/api/servers/${serverId}/changes-preview`, body);
    } catch (err) {
      toast(err.message, { kind: 'error', timeout: 8000 });
      return;
    } finally {
      busyCheck();
    }
    if (preview.changes.length === 0) {
      toast('No changes to save.');
      return;
    }
    // A rename or a note is saved right away. Only a change that rebuilds the
    // server is worth a second look; cancelling keeps the form as edited.
    if (preview.needsRecreate && !(await confirmSummary(preview))) return;
    const restore = setBusy(saveBtn, 'Saving…');
    try {
      const res = await fetch(`/api/servers/${serverId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        toast(data.error || friendlyError(res, { action: 'save your settings' }), { kind: 'error', timeout: 8000 });
        return;
      }
      toast(
        data.needsRecreate
          ? 'Saved. Resource changes take effect after you rebuild the server (the button appears in the header).'
          : 'Saved.'
      );
      dirty = false; // saved - leaving must not warn
      setTimeout(() => location.reload(), 900);
    } catch {
      toast(friendlyError(null, { action: 'save your settings' }), { kind: 'error' });
    } finally {
      restore();
    }
  });
}

/** The value attribute a control was rendered with (a slider's own value is rounded to its step). */
function renderedAttr(id) {
  return document.getElementById(id)?.getAttribute('value') ?? '';
}

/**
 * Every control in `scope` back to what the server rendered, whatever the
 * browser restored into it (see init). A slider whose setting lies outside
 * its usual range gets a range that holds it, and its readout shows the exact
 * setting until it is moved.
 * @param {Element} scope
 */
function resetToRendered(scope) {
  for (const el of scope.querySelectorAll('input, select, textarea')) {
    if (el instanceof HTMLSelectElement) {
      const i = [...el.options].findIndex((o) => o.defaultSelected);
      el.selectedIndex = i >= 0 ? i : 0;
    } else if (el instanceof HTMLTextAreaElement) {
      el.value = el.defaultValue;
    } else if (el instanceof HTMLInputElement) {
      if (el.type === 'file') continue;
      if (el.type === 'checkbox' || el.type === 'radio') {
        el.checked = el.defaultChecked;
      } else if (el.type === 'range') {
        const raw = (el.getAttribute('value') ?? '').trim();
        if (raw === '') {
          el.value = el.defaultValue;
          continue;
        }
        const { min, max } = fitRange({ min: Number(el.min), max: Number(el.max) }, Number(raw));
        el.min = String(min);
        el.max = String(max);
        el.value = raw;
        // app.js writes every readout from its slider once it runs (after this
        // page's script), so this one is written once the page has loaded.
        const out = el.dataset.out ? document.getElementById(el.dataset.out) : null;
        if (out) {
          let moved = false;
          el.addEventListener('input', () => (moved = true), { once: true });
          const show = () => {
            if (!moved)
              out.textContent =
                Number(raw) === 0 && el.dataset.zero ? el.dataset.zero : `${raw}${el.dataset.unit || ''}`;
          };
          if (document.readyState === 'complete') show();
          else document.addEventListener('DOMContentLoaded', show, { once: true });
        }
      } else {
        el.value = el.defaultValue;
      }
    }
  }
}

// Unpinned-pack warning: Pick a Version… pins the pack through the shared picker.
document.querySelector('[data-pack-change]')?.addEventListener('click', async (e) => {
  const { packChange: serverId, serverName } = e.currentTarget.dataset;
  await changePackVersion({ serverId, serverName });
});
