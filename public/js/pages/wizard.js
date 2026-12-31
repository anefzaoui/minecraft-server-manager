// Create-server wizard. TWO independent controls:
//   SOURCE TABS  - Vanilla | From mods | From modpack | From blueprint
//   SIMPLE/ADVANCED - whether the full itzg catalog (#wz-advanced) renders
// "From mods" is the modded-server hub: a loader-first browser (pick loader +
// MC → search Modrinth/CurseForge → per-mod version pinning with required
// dependencies auto-resolved for review) plus an optional "Auto-detect" solver.
// Vanilla/modpack/mods creation each run as ONE server-side task with real
// progress; blueprint imports via its own endpoint.
import { toast } from '../lib/toast.js';
import { friendlyError } from '../lib/errors.js';
import { openModal } from '../lib/modal.js';
import { runTask } from '../lib/progress.js';
import { checkFields, fieldError, showErrors } from '../lib/forms.js';
import { setBusy, withBusy } from '../lib/loading.js';
import { enhanceSelect } from '../lib/select.js';
import { showPackDetails, packIconHtml, formatDownloads } from './modpacks.js';
import { attachMotdEditor, toSectionCodes } from '../lib/motd.js';
import { initDockerSettings } from '../lib/dockerSettings.js';
import { wireCatalogConflicts } from '../lib/catalogConflicts.js';
import { escapeHtml } from '../lib/format.js';
import { showZipImportReport } from '../lib/zipImport.js';
import { openCollection } from '../lib/modCollection.js';
import { chosenPort } from '../lib/portChoice.js';
import { presetFits } from '../lib/presetFits.js';
import { offerTimezones } from '../lib/tzPicker.js';

const root = document.getElementById('wizard');
if (root) init();

function init() {
  let icon = 'grass';
  let accent = '#3fa62b';
  let type = document.querySelector('#wz-flavors [aria-pressed="true"]')?.dataset.type || 'VANILLA';

  pickGroup('wz-icons', 'icon', (v) => {
    icon = v;
  });
  pickGroup('wz-colors', 'accent', (v) => {
    accent = v;
    applyIconAccent();
  });

  // Icon tiles sit on a plate colored to match the chosen accent - keep every
  // tile (not just the selected one) in sync so switching accents previews
  // live, matching how the icon actually renders once picked.
  function applyIconAccent() {
    document.querySelectorAll('#wz-icons [data-icon]').forEach((btn) => {
      btn.style.background = accent;
    });
  }
  // Flavor-aware version defaults (#53): Paper & Purpur ship per-MC builds
  // that lag Mojang, so their tiles carry their own <code>data-mc-latest</code>.
  // Switching flavors re-annotates the LATEST option and, when the current
  // value is still the previous flavor's default, reseeds it to the newly
  // chosen latest so the pin never names a version the new loader cannot build.
  let lastFlavorLatest = null;
  const onFlavor = (v) => {
    type = v;
    refreshPresets();
    const tile = document.querySelector(`#wz-flavors [data-type="${v}"]`);
    const latest = tile?.dataset?.mcLatest;
    const versionSel = document.getElementById('wz-version');
    if (!versionSel || !latest) return;
    for (const opt of versionSel.options) {
      if (opt.value === 'LATEST') opt.textContent = `LATEST (${latest})`;
    }
    // Still on the LATEST sentinel? Leave it alone - the relabel above already
    // keeps it accurate, and pinning it to a concrete version here would
    // defeat the auto-tracking pin this feature exists to preserve. Only a
    // pin that was itself auto-set from the PREVIOUS flavor's latest follows
    // the new flavor forward.
    const current = versionSel.value;
    if (current === lastFlavorLatest) {
      const match = [...versionSel.options].find((opt) => opt.value === latest);
      if (match) versionSel.value = latest;
    }
    lastFlavorLatest = latest;
  };
  pickGroup('wz-flavors', 'type', onFlavor);

  // Visual MOTD editor (shared lib: toolbar + presets + live preview)
  const motd = document.getElementById('wz-motd');
  const preview = document.getElementById('wz-motd-preview');
  attachMotdEditor(motd, {
    preview,
    getName: () => document.getElementById('wz-name')?.value.trim() || 'My Server',
  });

  // ---- Source tabs + Advanced switch (two INDEPENDENT controls) ----
  const sourceTabsEl = document.getElementById('wz-source-tabs');
  const detailToggleEl = document.getElementById('wz-detail-toggle');
  const advSwitch = document.getElementById('wz-advanced-switch');
  const modsPanel = document.getElementById('wz-mods-panel');
  const packPanel = document.getElementById('wz-modpack');
  const bpPanel = document.getElementById('wz-blueprint-panel');
  const flavorCard = document.getElementById('wz-card-flavor');
  const worldCard = document.getElementById('wz-card-world');
  const resourcesCard = document.getElementById('wz-card-resources');
  const advPanel = document.getElementById('wz-advanced');
  const extraEnvInput = document.getElementById('wz-extra-env');
  if (advPanel) wireCatalogConflicts(advPanel, { toast });
  offerTimezones(advPanel?.querySelector('[data-catalog-key="TZ"]'));

  let sourceTab = 'vanilla';
  let detail = 'simple';
  // From-mods sub-mode + the loader/version chosen by the Auto-detect solver.
  let modsMode = 'browse';
  const solverState = { pick: null, mods: [] };

  // Segmented controls carry selection in aria-selected (tabs) / aria-pressed
  // (toggles); the .seg-btn CSS styles off the attribute.
  function setClasses(btn, on) {
    btn.setAttribute(btn.getAttribute('role') === 'tab' ? 'aria-selected' : 'aria-pressed', String(on));
  }

  // The server types this page may create right now: one, or a few while the
  // pack isn't picked yet. A panel-wide default for a setting of another type
  // (Hangar plugins on Vanilla, say) could keep the server from starting.
  const LOADER_TYPES = ['FABRIC', 'FORGE', 'NEOFORGE', 'QUILT'];
  const PACK_TYPES = { modrinth: ['MODRINTH'], curseforge: ['AUTO_CURSEFORGE'], gtnh: ['GTNH'] };
  function possibleTypes() {
    if (sourceTab === 'vanilla') return [type];
    if (sourceTab === 'mods') {
      const loader = modsMode === 'auto' ? solverState.pick?.loader : browser.getState().loader;
      return loader ? [loader.toUpperCase()] : LOADER_TYPES;
    }
    const zip = zipPicker?.getState();
    if (zip) return zip.loader ? [zip.loader.toUpperCase()] : LOADER_TYPES;
    return PACK_TYPES[packPicker?.getSelection()?.platform] || Object.values(PACK_TYPES).flat();
  }

  const advFields = () => [...(advPanel?.querySelectorAll('[data-catalog-key][data-catalog-scope="env"]') || [])];
  const fieldValue = (el) => (el.type === 'checkbox' ? String(el.checked) : el.value.trim());
  /** What the page put in a field when it loaded: the panel's own default, or the image's. */
  const startValue = (el) => {
    if (el.type === 'checkbox') return String(el.defaultChecked);
    if (el.tagName === 'SELECT') return ([...el.options].find((o) => o.defaultSelected) || el.options[0])?.value || '';
    return el.defaultValue.trim();
  };
  const ram = document.getElementById('wz-ram');
  const fits = (el, types) =>
    presetFits(
      { key: el.dataset.catalogKey, value: startValue(el), types: el.dataset.catalogTypes },
      { types, heapMb: Number(ram.value) }
    );
  ram.addEventListener('input', () => refreshPresets());

  /** Name the panel's defaults that apply but have no control in view. */
  function refreshPresets() {
    const box = document.getElementById('wz-presets');
    if (!box) return;
    const hidden = advPanel?.classList.contains('hidden');
    const types = hidden && sourceTab !== 'blueprint' ? possibleTypes() : [];
    const names = types.length
      ? advFields()
          .filter((el) => el.dataset.catalogPreset !== undefined && fits(el, types))
          .map((el) =>
            (el.dataset.label || el.closest('div')?.querySelector('label')?.firstChild?.textContent || '').trim()
          )
      : [];
    if (types.length && extraEnvInput?.defaultValue.trim()) names.push('Extra Environment Variables');
    box.classList.toggle('hidden', !names.length);
    const shown = names.slice(0, 5).join(', ') + (names.length > 5 ? `, and ${names.length - 5} more` : '');
    document.getElementById('wz-presets-text').textContent =
      `This panel also has its own defaults for: ${shown}. Turn on Advanced Options to see or change them for this server.`;
  }

  /** Grey out a whole section: dim it and disable every control inside. */
  function setSectionDisabled(card, disabled) {
    if (!card) return;
    card.classList.toggle('opacity-50', disabled);
    card.classList.toggle('pointer-events-none', disabled);
    card.querySelectorAll('input, select, textarea, button').forEach((el) => {
      el.disabled = disabled;
    });
  }

  function refreshDetailUI() {
    // Advanced env applies to vanilla, from-mods AND pack servers (extra env is
    // honored by the image); a blueprint owns its env, so hide it there.
    const allowAdvanced = sourceTab !== 'blueprint';
    detailToggleEl?.classList.toggle('hidden', !allowAdvanced);
    advPanel?.classList.toggle('hidden', !(allowAdvanced && detail === 'advanced'));
    if (advSwitch) advSwitch.checked = detail === 'advanced';
    refreshPresets();
  }

  /** Show/hide the From-mods sub-panels for the current sub-mode. */
  function refreshModsMode() {
    document.getElementById('wz-mods-browse')?.classList.toggle('hidden', modsMode !== 'browse');
    document.getElementById('wz-solver')?.classList.toggle('hidden', modsMode !== 'auto');
    document
      .getElementById('wz-mods-mode')
      ?.querySelectorAll('[data-mode]')
      .forEach((b) => setClasses(b, b.dataset.mode === modsMode));
  }

  function refreshPanels() {
    modsPanel?.classList.toggle('hidden', sourceTab !== 'mods');
    packPanel?.classList.toggle('hidden', sourceTab !== 'modpack');
    bpPanel?.classList.toggle('hidden', sourceTab !== 'blueprint');
    // Flavor & version card is the Vanilla tab's own - the mod loaders live in
    // the From-mods browser, and modpack/blueprint dictate their own type.
    flavorCard?.classList.toggle('hidden', sourceTab !== 'vanilla');
    // Blueprint owns world/rules/resources (audit F2): grey them out for real.
    setSectionDisabled(worldCard, sourceTab === 'blueprint');
    setSectionDisabled(resourcesCard, sourceTab === 'blueprint');
    if (sourceTab === 'mods') refreshModsMode();
    refreshDetailUI();
  }

  function setSourceTab(tab) {
    if (sourceTab === tab) return;
    // Leaving From-mods clears its queued selection so Create never silently
    // installs mods chosen under another tab.
    if (sourceTab === 'mods') {
      const hadSelection = browser.count() > 0 || solverState.pick;
      browser.clear();
      solverState.pick = null;
      solverState.mods = [];
      if (hadSelection) toast('Left "From Mods". The queued mods were cleared.', { kind: 'info' });
    }
    sourceTab = tab;
    sourceTabsEl?.querySelectorAll('[data-source]').forEach((b) => setClasses(b, b.dataset.source === tab));
    refreshPanels();
    if (tab === 'mods') document.getElementById('wz-mods-q')?.focus();
    if (tab === 'modpack') document.getElementById('wz-pack-q')?.focus();
  }

  sourceTabsEl?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-source]');
    if (btn) setSourceTab(btn.dataset.source);
  });
  advSwitch?.addEventListener('change', () => {
    detail = advSwitch.checked ? 'advanced' : 'simple';
    refreshDetailUI();
  });
  document.getElementById('wz-mods-mode')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-mode]');
    if (!btn) return;
    modsMode = btn.dataset.mode;
    refreshModsMode();
    document.getElementById(modsMode === 'auto' ? 'wz-solver-q' : 'wz-mods-q')?.focus();
  });

  initSolver({
    onApplied: (pair, mods) => {
      solverState.pick = pair;
      solverState.mods = mods;
    },
  });

  const browser = initModBrowser();
  const packPicker = initPackPicker();
  const zipPicker = initZipUpload();
  initPortCheck();
  initPortCheck({ bedrock: true });
  refreshPanels();
  if (type !== 'VANILLA') onFlavor(type); // the panel's default type: name its own latest version

  // Deep link from the pack browser / details modal:
  // /servers/new?pack=<platform>:<ref>[&version=<id>] → From-modpack, prefilled.
  const params = new URLSearchParams(location.search);
  const packParam = /^(modrinth|curseforge):(.+)$/.exec(params.get('pack') || '');
  if (packParam && packPicker) {
    setSourceTab('modpack');
    packPicker.select(packParam[1], packParam[2], params.get('version') || undefined);
  }

  /**
   * Collect only NON-DEFAULT advanced values as env vars. With Advanced Options
   * off, nobody sees the fields: then the panel's own defaults count, not what
   * was typed there before.
   */
  function collectAdvancedEnv() {
    const env = {};
    if (!advPanel) return env;
    const open = !advPanel.classList.contains('hidden');
    const types = possibleTypes();
    for (const el of advFields()) {
      const start = startValue(el);
      const value = open ? fieldValue(el) : start;
      const untouched = el.dataset.catalogPreset !== undefined && value === start;
      if (untouched && !fits(el, types)) continue;
      const def = el.dataset.catalogDefault || (el.type === 'checkbox' ? 'false' : '');
      if (value && value !== def) env[el.dataset.catalogKey] = value;
    }
    const extra = (open ? extraEnvInput?.value : extraEnvInput?.defaultValue) || '';
    for (const line of extra.split(/\r?\n/)) {
      const m = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line.trim());
      if (m) env[m[1]] = m[2];
    }
    return env;
  }
  window.__wzCollectAdvancedEnv = collectAdvancedEnv;

  /** Simple-mode world/rules env, shared by the vanilla, modpack and mods paths. */
  function collectSimpleEnv() {
    return {
      MOTD: toSectionCodes(motd.value), // vanilla renders § codes only
      DIFFICULTY: document.getElementById('wz-difficulty').value,
      MODE: document.getElementById('wz-mode').value,
      PVP: document.getElementById('wz-pvp').value,
      MAX_PLAYERS: String(Number(document.getElementById('wz-maxplayers').value) || 10),
      ...(document.getElementById('wz-seed').value.trim()
        ? { SEED: document.getElementById('wz-seed').value.trim() }
        : {}),
      ...collectAdvancedEnv(),
    };
  }

  const portInput = document.getElementById('wz-port');
  let portTouched = false;
  // Use Next Free Port fires this too, for the check: that is a suggestion again, not a choice.
  portInput.addEventListener('input', (e) => {
    portTouched = e.isTrusted;
  });
  const bedrockOn = document.getElementById('wz-bedrock');
  const bedrockInput = document.getElementById('wz-bedrock-port');
  let bedrockTouched = false;
  bedrockInput.addEventListener('input', (e) => {
    bedrockTouched = e.isTrusted;
  });
  bedrockOn.addEventListener('change', () => {
    document.getElementById('wz-bedrock-fields').classList.toggle('hidden', !bedrockOn.checked);
    bedrockInput.disabled = !bedrockOn.checked; // out of sight, so it isn't checked either
    if (bedrockOn.checked && !bedrockInput.value) document.getElementById('wz-bedrock-port-next').click();
  });
  if (bedrockOn.checked) bedrockOn.dispatchEvent(new Event('change')); // the panel's default is on
  // A blueprint of a server Bedrock players could join suggests the same.
  document.getElementById('wz-blueprint')?.addEventListener('change', (e) => {
    const wanted = Boolean(e.target.selectedOptions[0]?.hasAttribute('data-bedrock'));
    if (bedrockOn.checked === wanted) return;
    bedrockOn.checked = wanted;
    bedrockOn.dispatchEvent(new Event('change', { bubbles: true }));
  });

  /**
   * Only ports the person set: the panel picks one otherwise, and may move to
   * the next free one if it is busy when the server first starts.
   */
  function chosenPorts() {
    const own = (input, touched) => chosenPort({ value: input.value, suggested: input.defaultValue, touched });
    return {
      portGame: own(portInput, portTouched),
      ...(bedrockOn.checked ? { withBedrock: true, portBedrock: own(bedrockInput, bedrockTouched) } : {}),
    };
  }

  function resources() {
    const quotaRaw = document.getElementById('wz-quota').value.trim();
    return {
      // The panel works out the container's memory limit from it.
      heapMb: Number(document.getElementById('wz-ram').value),
      // Blank = "use the admin-configured default", not a hard 0 (which means
      // quota off) - an empty field must never silently flip the quota off.
      diskQuotaGb: quotaRaw === '' ? undefined : Number(quotaRaw),
      ...chosenPorts(),
    };
  }

  // ---- Advanced Docker settings: name, network, extra ports/binds ----
  const dockerSettings = initDockerSettings({
    name: 'wz-docker-name',
    network: 'wz-docker-network',
    ports: 'wz-docker-ports',
    binds: 'wz-docker-binds',
    portAdd: 'wz-docker-port-add',
    bindAdd: 'wz-docker-bind-add',
    previewBtn: 'wz-docker-preview',
  });
  dockerSettings.openPreview(async () => {
    const r = resources();
    const body = {
      type,
      mcVersion: document.getElementById('wz-version')?.value,
      heapMb: r.heapMb,
      portGame: Number(portInput.value) || undefined, // the preview names the suggested ports
      ...(bedrockOn.checked ? { withBedrock: true, portBedrock: Number(bedrockInput.value) || undefined } : {}),
      env: collectSimpleEnv(),
      ...collectDockerOverrides(),
    };
    const res = await fetch('/api/docker/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || friendlyError(res, { action: 'build the preview' }));
    return data.yaml;
  });

  /** Only meaningful under Advanced options - matches collectAdvancedEnv's own guard. */
  function collectDockerOverrides() {
    if (!advPanel || advPanel.classList.contains('hidden')) return {};
    return dockerSettings.collectOverrides();
  }

  document.getElementById('wz-create').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    if (btn.dataset.busy) return;
    const nameField = document.getElementById('wz-name');
    const name = (nameField.value = nameField.value.trim());
    // Card by card, and only the ones on screen: a value on another tab isn't used.
    if (![...root.children].filter((card) => card.offsetParent).every((card) => checkFields(card))) return;
    const half = advPanel && !advPanel.classList.contains('hidden') ? dockerSettings.halfFilled() : null;
    if (half) {
      toast(half, { kind: 'error', timeout: 8000 });
      return;
    }
    // Busy for the WHOLE flow: dismissing a progress modal used to leave this
    // button clickable while the create still ran - duplicate servers.
    const restore = setBusy(btn, 'Creating…');
    try {
      if (sourceTab === 'blueprint') await createFromBlueprint(name);
      else if (sourceTab === 'modpack') await createFromPack(name);
      else if (sourceTab === 'mods') await createFromMods(name);
      else await createVanilla(name);
    } finally {
      restore();
    }
  });

  // Mods picked one by one are gone with the page: ask before it goes.
  let leaving = false;
  let sentPicks = ''; // the ones a server is already being created from
  const picks = () => JSON.stringify(browser.getState().mods);
  window.addEventListener('beforeunload', (e) => {
    if (!leaving && browser.count() > 0 && picks() !== sentPicks) e.preventDefault();
  });
  const openServer = (id) => {
    leaving = true;
    location.href = `/servers/${id}`;
  };

  /** What the panel answered: beside the port it is about, or as a toast. */
  function refused(message, timeout = 12000) {
    const port = /^Port (\d+) is already in use/.exec(message || '')?.[1];
    const field = port && [portInput, bedrockInput].find((f) => !f.disabled && f.value === port);
    if (field) showErrors(root, { [field.id]: message });
    else toast(message || 'That server could not be created. Please try again.', { kind: 'error', timeout });
  }

  // ---- Create: blueprint (import with full identity overrides) ----
  async function createFromBlueprint(name) {
    const blueprintId = document.getElementById('wz-blueprint')?.value;
    if (!blueprintId) {
      showErrors(root, { 'wz-blueprint': 'Choose a blueprint first.' });
      return;
    }
    const modal = openModal({
      title: `Creating ${name} from a blueprint…`,
      size: 'sm',
      content:
        '<div class="space-y-3 text-sm"><p>Installing the blueprint: the pinned pack, custom mods (each hash-verified), and config files.</p><div class="meter meter-indeterminate"><div class="bg-grass-500" style="width:25%"></div></div><p class="text-xs text-ink-faint">Closing this window doesn\'t cancel the import. It keeps running in the background.</p></div>',
    });
    try {
      const res = await fetch('/api/blueprints/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          blueprintId,
          overrides: {
            name,
            icon,
            accent,
            ...(document.getElementById('wz-desc').value.trim()
              ? { description: document.getElementById('wz-desc').value.trim() }
              : {}),
            ...chosenPorts(),
            withBedrock: bedrockOn.checked, // unticked: no, also when the blueprint had it
            ...collectDockerOverrides(),
          },
        }),
      });
      const data = await res.json();
      modal.close();
      if (!res.ok || !data.ok) {
        refused(data.error || friendlyError(res, { action: 'import that blueprint' }), 10000);
        return;
      }
      toast(`${name} created from blueprint.`);
      openServer(data.server.id);
    } catch {
      modal.close();
      toast(friendlyError(null, { action: 'import that blueprint' }), { kind: 'error' });
    }
  }

  // ---- Create: modpack (ONE server-side task - real progress end to end) ----
  async function createFromPack(name) {
    // An uploaded custom zip supersedes any picked catalog pack.
    const zipState = zipPicker && zipPicker.getState();
    if (zipState) return createFromZip(name, zipState);
    const selection = packPicker && packPicker.getSelection();
    if (!selection) {
      showErrors(root, { 'wz-pack-q': 'Search and pick a modpack first, or upload your own file.' });
      return;
    }
    const r = resources();
    const body = {
      name,
      description: document.getElementById('wz-desc').value.trim(),
      icon,
      accent,
      platform: selection.platform,
      ref: selection.ref,
      versionId: document.getElementById('wz-pack-version')?.value || selection.resolved.versionId,
      ...r,
      env: collectSimpleEnv(),
      ...collectDockerOverrides(),
    };
    try {
      const result = await runTask({
        title: `Creating ${name}: ${selection.resolved.projectName}…`,
        start: async () => {
          const res = await fetch('/api/servers/from-pack', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          });
          const data = await res.json();
          if (!res.ok || !data.ok) throw new Error(data.error || friendlyError(res, { action: 'create the server' }));
          return data.taskId;
        },
      });
      toast(`${name} created. ${result.pack.name} ${result.pack.version} is pinned. Starting up now.`);
      openServer(result.serverId);
    } catch (err) {
      if (err.dismissed) return; // creation continues server-side - task tray takes over
      refused(err.message);
    }
  }

  // ---- Create: custom zip (CF export or jar zip → create → bulk install → start) ----
  async function createFromZip(name, zipState) {
    const loader = zipState.loader;
    const mcVersion = zipState.mcVersion;
    if (!loader || !mcVersion) {
      toast('Pick the loader and Minecraft version for this zip first.', { kind: 'error' });
      return;
    }
    // Jar zips: preselect only jars that can run on the chosen loader (a jar
    // with no readable loader info stays in - the server may still want it).
    let selections;
    if (zipState.preview.type === 'jars' && loader !== 'paper') {
      selections = zipState.preview.items
        .filter((i) => {
          const loaders = (i.identity && i.identity.loaders) || [];
          return !loaders.length || loaders.map((l) => l.toLowerCase()).includes(loader);
        })
        .map((i) => i.entry);
    }
    const body = {
      name,
      description: document.getElementById('wz-desc').value.trim(),
      icon,
      accent,
      loader,
      mcVersion,
      ...(zipState.loaderVersion ? { loaderVersion: zipState.loaderVersion } : {}),
      ...(zipState.nativeLoader ? { nativeLoader: true } : {}),
      uploadToken: zipState.uploadToken,
      ...(selections ? { selections } : {}),
      applyOverrides: Boolean(zipState.applyOverrides),
      ...resources(),
      env: collectSimpleEnv(),
      ...collectDockerOverrides(),
    };
    try {
      const result = await runTask({
        title: `Creating ${name} from zip…`,
        start: async () => {
          const res = await fetch('/api/servers/from-zip', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          });
          const data = await res.json();
          if (!res.ok || !data.ok) throw new Error(data.error || friendlyError(res, { action: 'create the server' }));
          return data.taskId;
        },
      });
      zipPicker.clear();
      showZipImportReport({
        serverId: result.serverId,
        report: result.report,
        onDone: () => {
          openServer(result.serverId);
        },
      });
    } catch (err) {
      if (err.dismissed) return; // creation continues server-side - task tray takes over
      refused(err.message);
    }
  }

  // ---- Create: from mods (ONE server-side task - create → install pinned → start) ----
  async function createFromMods(name) {
    let loader;
    let mcVersion;
    let loaderVersion = '';
    let mods;
    if (modsMode === 'auto') {
      if (!solverState.pick) {
        showErrors(root, { 'wz-solver-q': 'Add your mods, press Solve Compatibility, then apply the result.' });
        return;
      }
      loader = solverState.pick.loader;
      mcVersion = solverState.pick.mcVersion;
      mods = solverState.mods; // [{platform, ref}] — latest matching build of each
    } else {
      await browser.depsReady(); // creating mid-check would leave the libraries out
      const state = browser.getState();
      loader = state.loader;
      mcVersion = state.mc;
      loaderVersion = state.loaderVersion;
      mods = state.mods;
    }
    if (!loader || !mcVersion) {
      toast('Pick a loader and Minecraft version first.', { kind: 'error' });
      return;
    }
    const body = {
      name,
      description: document.getElementById('wz-desc').value.trim(),
      icon,
      accent,
      loader,
      mcVersion,
      ...(loaderVersion ? { loaderVersion } : {}),
      mods,
      ...resources(),
      env: collectSimpleEnv(),
      ...collectDockerOverrides(),
    };
    try {
      const result = await runTask({
        title: `Creating ${name} (${capitalize(loader)})…`,
        start: async () => {
          const res = await fetch('/api/servers/from-mods', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          });
          const data = await res.json();
          if (!res.ok || !data.ok) throw new Error(data.error || friendlyError(res, { action: 'create the server' }));
          return data.taskId;
        },
      });
      if (result.failed && result.failed.length) {
        toast(
          `${name} created. ${result.installed} of ${result.total} mods installed. These failed: ${result.failed.join(', ')}.`,
          {
            kind: 'error',
            timeout: 14000,
          }
        );
      } else {
        toast(
          `${name} created${result.total ? `. ${result.total} mod${result.total === 1 ? '' : 's'} installed` : ''}. Starting up now.`
        );
      }
      openServer(result.serverId);
    } catch (err) {
      if (err.dismissed) {
        sentPicks = JSON.stringify(mods); // creation goes on without this page, and the task tray says how it went
        return;
      }
      refused(err.message);
    }
  }

  // ---- Create: vanilla / plugin server (no mods) ----
  async function createVanilla(name) {
    const body = {
      name,
      description: document.getElementById('wz-desc').value.trim(),
      icon,
      accent,
      type,
      mcVersion: document.getElementById('wz-version').value,
      ...resources(),
      env: collectSimpleEnv(),
      ...collectDockerOverrides(),
      start: true,
    };

    const modal = openModal({
      title: `Creating ${name}…`,
      size: 'sm',
      content: `<div class="space-y-3 text-sm">
        <p>Downloading the server image if needed (the first time can take a few minutes), creating the container, and starting it.</p>
        <div class="meter meter-indeterminate"><div class="bg-grass-500" style="width:25%"></div></div>
        <p class="text-xs text-ink-faint">Closing this window doesn't cancel the creation. It keeps running in the background.</p>
      </div>`,
    });

    try {
      const res = await fetch('/api/servers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      modal.close();
      if (!res.ok || !data.ok) {
        refused(data.error || friendlyError(res, { action: 'create the server' }), 10000);
        return;
      }
      toast(`${name} created. Starting up now.`);
      openServer(data.server.id);
    } catch {
      modal.close();
      toast(friendlyError(null, { action: 'create the server' }), { kind: 'error' });
    }
  }
}

// ---- Live port validation ---------------------------------------------------

/** The game port's field, or with `bedrock` the Bedrock port's. */
function initPortCheck({ bedrock = false } = {}) {
  const field = bedrock ? 'wz-bedrock-port' : 'wz-port';
  const input = document.getElementById(field);
  const help = document.getElementById(`${field}-help`);
  if (!input || !help) return;
  const setHelp = (text, cls) => {
    help.textContent = text;
    help.className = `help ${cls}`;
  };
  let timer;
  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(check, 400);
  });
  const next = document.getElementById(`${field}-next`);
  next?.addEventListener('click', async () => {
    const restore = setBusy(next);
    try {
      const res = await fetch(`/api/ports/suggest?bedrock=${bedrock}`);
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error();
      // The suggestion again: the server may take a later one if this gets busy.
      input.value = input.defaultValue = String(bedrock ? data.ports.bedrock : data.ports.game);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    } catch {
      setHelp('Could not look for a free port right now.', 'text-danger');
    } finally {
      restore();
    }
  });
  async function check() {
    const port = Number(input.value);
    if (!Number.isInteger(port) || port < 1024 || port > Number(input.max)) {
      if (input.value) checkFields(input.parentElement);
      return;
    }
    try {
      const res = await fetch(`/api/ports/check?port=${port}&bedrock=${bedrock}`);
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'The port check could not be completed.');
      if (Number(input.value) !== port) return; // user kept typing - stale
      if (data.free && bedrock) {
        setHelp(`Port ${port} is free on TCP and UDP. Geyser needs both: forward both on your router.`, 'text-ok');
      } else if (data.free) setHelp(`Port ${port} is free. RCON will use ${port + 1000}.`, 'text-ok');
      else {
        setHelp('The next free port is one press away.', 'text-ink-faint');
        fieldError(input, `Port ${port} is already in use. Pick another.`);
      }
    } catch {
      setHelp('Could not check the port right now.', 'text-ink-faint');
    }
  }
}

// ---- From-mods: loader-first browser ----------------------------------------
// Pick loader + MC → search Modrinth/CurseForge → a full list of selected mods
// (icon, name, description, version dropdown) with required dependencies
// auto-resolved into "added as dependency" rows the user can edit or remove.

function initModBrowser() {
  const panel = document.getElementById('wz-mods-browse');
  if (!panel)
    return {
      getState: () => ({ loader: '', mc: '', loaderVersion: '', mods: [] }),
      depsReady: async () => {},
      clear() {},
      count: () => 0,
    };

  const mcSel = document.getElementById('wz-mods-mc');
  const loaderVerSel = document.getElementById('wz-mods-loaderver');
  const q = document.getElementById('wz-mods-q');
  const platformsEl = document.getElementById('wz-mods-platforms'); // absent when no CF key
  const resultsEl = document.getElementById('wz-mods-results');
  const selectedWrap = document.getElementById('wz-mods-selected-wrap');
  const selectedEl = document.getElementById('wz-mods-selected');
  const countEl = document.getElementById('wz-mods-count');
  const depHintEl = document.getElementById('wz-mods-dephint');

  let loader = 'fabric';
  let platform = 'modrinth';
  const picked = new Map(); // key -> {platform, ref, projectId, name, description, iconUrl, versions, versionId}
  const deps = new Map(); // key -> {platform, ref, projectId, name, iconUrl, versions, versionId, dependency:true}
  const suppressed = new Set(); // dep keys the user removed - don't re-add
  let lastResults = [];

  const key = (p, ref) => `${p}:${ref}`;
  const mc = () => mcSel?.value || '';
  // Cleanroom runs Forge mods, so that is what the mod sites are asked for.
  const modLoader = () => (loader === 'cleanroom' ? 'forge' : loader);

  // Seed the MC picker from the Vanilla tab's full version list (concrete
  // versions only - mods need a real MC), defaulting to the newest release.
  (function seedMcOptions() {
    const src = document.getElementById('wz-version');
    if (!src || !mcSel) return;
    const opts = [...src.options].filter((o) => o.value !== 'LATEST');
    mcSel.innerHTML = opts
      .map(
        (o) =>
          `<option value="${escapeHtml(o.value)}"${o.dataset.desc ? ` data-desc="${escapeHtml(o.dataset.desc)}"` : ''}>${escapeHtml(o.value)}</option>`
      )
      .join('');
    const latestRelease = opts.find((o) => !o.dataset.desc); // releases carry no channel desc
    mcSel.value = latestRelease ? latestRelease.value : opts[0]?.value || '';
    mcSel.dispatchEvent(new Event('change', { bubbles: true }));
  })();

  pickGroup(
    'wz-loaders',
    'loader',
    (v) => {
      loader = v;
      fixMcFor(v);
      clearSelection(true);
      refreshLoaderBuilds();
      if (q.value.trim()) search();
    },
    ['border-grass-500', 'text-ok']
  );

  // Cleanroom only exists for 1.12.2: that version, and no choice. The version
  // picked before comes back with the next loader.
  let mcBefore = null;
  function fixMcFor(v) {
    const fixed = v === 'cleanroom';
    document.getElementById('wz-cleanroom-note')?.classList.toggle('hidden', !fixed);
    if (!mcSel || fixed === mcSel.disabled) return;
    if (fixed) {
      mcBefore = mcSel.value;
      if (![...mcSel.options].some((o) => o.value === '1.12.2')) mcSel.add(new Option('1.12.2', '1.12.2'));
    }
    mcSel.value = fixed ? '1.12.2' : mcBefore;
    mcSel.disabled = fixed;
    mcSel.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function syncPlatformChips() {
    platformsEl?.querySelectorAll('[data-platform]').forEach((b) => {
      b.setAttribute('aria-pressed', String(b.dataset.platform === platform));
    });
  }
  platformsEl?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-platform]');
    if (!btn) return;
    platform = btn.dataset.platform;
    syncPlatformChips();
    if (q.value.trim()) search();
  });

  mcSel?.addEventListener('change', () => {
    clearSelection(true);
    refreshLoaderBuilds();
    if (q.value.trim()) search();
  });
  loaderVerSel?.addEventListener('change', () => {}); // value read on demand in getState

  let searchTimer;
  q.addEventListener('input', () => {
    clearTimeout(searchTimer);
    if (!q.value.trim()) {
      resultsEl.classList.add('hidden');
      resultsEl.innerHTML = '';
      return;
    }
    searchTimer = setTimeout(search, 350);
  });

  async function refreshLoaderBuilds() {
    if (!loaderVerSel) return;
    loaderVerSel.innerHTML = '<option value="">Latest (Recommended)</option>';
    loaderVerSel.dispatchEvent(new Event('change', { bubbles: true }));
    try {
      const res = await fetch(
        `/api/loaders/versions?loader=${encodeURIComponent(loader)}&mc=${encodeURIComponent(mc())}`
      );
      const data = await res.json();
      if (!res.ok || !data.ok) return;
      loaderVerSel.innerHTML = (data.builds || [{ version: '', label: 'Latest (Recommended)' }])
        .map((b) => `<option value="${escapeHtml(b.version)}">${escapeHtml(b.label)}</option>`)
        .join('');
      loaderVerSel.value = data.default || '';
      loaderVerSel.dispatchEvent(new Event('change', { bubbles: true }));
    } catch {
      /* offline - the Latest option still works */
    }
  }

  let searchSeq = 0; // a slow earlier response must not overwrite a newer one
  async function search() {
    const term = q.value.trim();
    if (!term) return;
    const seq = ++searchSeq;
    resultsEl.classList.remove('hidden');
    resultsEl.innerHTML = '<div class="p-3 text-center text-sm text-ink-faint">Searching…</div>';
    try {
      const url = `/api/mods/search?q=${encodeURIComponent(term)}&platform=${platform}&loader=${encodeURIComponent(modLoader())}&mc=${encodeURIComponent(mc())}`;
      const res = await fetch(url);
      const data = await res.json();
      if (seq !== searchSeq) return;
      if (!res.ok || !data.ok) throw new Error(data.error || friendlyError(res, { action: 'search for mods' }));
      lastResults = data.results;
      renderResults();
    } catch (err) {
      if (seq !== searchSeq) return;
      resultsEl.innerHTML = `<div class="p-3 text-center text-sm text-danger">${escapeHtml(err.message)}</div>`;
    }
  }

  function renderResults() {
    if (!lastResults.length) {
      resultsEl.innerHTML = `<div class="p-3 text-center text-sm text-ink-faint">No ${escapeHtml(capitalize(modLoader()))} mods found for ${escapeHtml(mc())}.</div>`;
      return;
    }
    resultsEl.innerHTML = lastResults
      .map((m, i) => {
        const added = picked.has(key(m.platform, m.ref));
        return `
      <div class="flex items-center gap-2.5 border-b border-line px-2.5 py-2 text-sm last:border-b-0">
        ${packIconHtml(m.iconUrl, 'size-9')}
        <span class="min-w-0 flex-1">
          <span class="block truncate font-medium">${escapeHtml(m.name)}</span>
          <span class="block truncate text-xs text-ink-faint">${escapeHtml(m.description || '')}</span>
        </span>
        <span class="shrink-0 font-mono text-xs text-ink-faint">${formatDownloads(m.downloads)}</span>
        <button type="button" class="btn btn-sm shrink-0" data-add="${i}" ${added ? 'disabled' : ''}>${added ? 'Added' : 'Add'}</button>
      </div>`;
      })
      .join('');
  }

  resultsEl.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-add]');
    if (!btn) return;
    const hit = lastResults[Number(btn.dataset.add)];
    if (hit) withBusy(btn, 'Adding…', () => addMod(hit));
  });

  async function fetchVersions(p, ref) {
    const url = `/api/mods/versions?platform=${p}&ref=${encodeURIComponent(ref)}&loader=${encodeURIComponent(modLoader())}&mc=${encodeURIComponent(mc())}`;
    const res = await fetch(url);
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || friendlyError(res, { action: 'load the version list' }));
    return data.versions || [];
  }

  async function addMod(hit) {
    const k = key(hit.platform, hit.ref);
    if (picked.has(k)) return;
    try {
      const versions = await fetchVersions(hit.platform, hit.ref);
      if (!versions.length) {
        toast(`${hit.name} has no ${capitalize(modLoader())} build for ${mc()}.`, { kind: 'error' });
        return;
      }
      picked.set(k, {
        platform: hit.platform,
        ref: hit.ref,
        projectId: hit.projectId,
        name: hit.name,
        description: hit.description || '',
        iconUrl: hit.iconUrl,
        versions,
        versionId: versions[0].versionId,
      });
      suppressed.delete(k); // re-adding a manually-removed dep un-suppresses it
      renderSelected();
      renderResults();
      resolveDeps();
    } catch (err) {
      toast(err.message, { kind: 'error' });
    }
  }

  // The dependency check takes 50 picked mods, and a new server up to 100 in all.
  const MAX_PICKED = 50;
  const MAX_TOTAL = 100;

  /** Mods picked from a Modrinth collection, with what they need, already matched to loader + version. */
  function addFromCollection({ items, deps: needs }) {
    const entry = (m) => ({
      platform: 'modrinth',
      ref: m.slug,
      projectId: m.projectId,
      name: m.name,
      description: m.description || '',
      iconUrl: m.iconUrl,
      versions: m.builds,
      versionId: m.versionId,
    });
    const fresh = items.filter((m) => !picked.has(key('modrinth', m.slug)));
    const extra = needs.filter((m) => !picked.has(key('modrinth', m.slug)));
    if (picked.size + fresh.length > MAX_PICKED || picked.size + fresh.length + extra.length > MAX_TOTAL) {
      toast(
        `A new server starts with up to ${MAX_PICKED} picked mods. Untick some here, and add them from the server's Mods tab later.`,
        { kind: 'error', timeout: 9000 }
      );
      return false;
    }
    for (const m of fresh) {
      const k = key('modrinth', m.slug);
      picked.set(k, entry(m));
      deps.delete(k);
      suppressed.delete(k);
    }
    for (const m of extra) {
      const k = key('modrinth', m.slug);
      if (!picked.has(k)) deps.set(k, { ...entry(m), dependency: true });
      suppressed.delete(k);
    }
    renderSelected();
    renderResults();
    resolveDeps();
    toast(
      fresh.length
        ? `Added ${fresh.length} ${fresh.length === 1 ? 'mod' : 'mods'} from the collection.`
        : 'These mods are in your selection already.'
    );
    return true;
  }

  document
    .getElementById('wz-mods-collection')
    ?.addEventListener('click', () =>
      openCollection({ target: { loader: modLoader(), mc: mc() }, onPick: addFromCollection })
    );

  function removeEntry(k) {
    if (picked.has(k)) {
      picked.delete(k);
      resolveDeps(); // orphaned dependencies drop out on the next resolve
    } else if (deps.has(k)) {
      deps.delete(k);
      suppressed.add(k); // don't let the resolver bring it straight back
    }
    renderSelected();
    renderResults();
  }

  let depTimer;
  let depRun = null; // the newest check, waiting or under way
  function resolveDeps() {
    clearTimeout(depTimer);
    depRun = null;
    depTimer = setTimeout(startResolveDeps, 300);
  }

  function startResolveDeps() {
    depTimer = null;
    const run = doResolveDeps(() => depRun === run);
    depRun = run;
    return run;
  }

  /** Settles once the dependencies of the current choice are known. */
  async function depsReady() {
    if (depTimer) {
      clearTimeout(depTimer);
      startResolveDeps();
    }
    await depRun;
  }

  async function doResolveDeps(isCurrent) {
    const selection = [...picked.values()].map((m) => ({ platform: m.platform, ref: m.ref, versionId: m.versionId }));
    if (!selection.length) {
      deps.clear();
      renderSelected();
      return;
    }
    if (depHintEl) depHintEl.textContent = 'Resolving dependencies…';
    try {
      const res = await fetch('/api/mods/deps', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ loader: modLoader(), mc: mc(), selection }),
      });
      const data = await res.json();
      if (!isCurrent()) return; // the choice changed meanwhile; its own check answers
      if (!res.ok || !data.ok) throw new Error(data.error || friendlyError(res, { action: 'resolve dependencies' }));
      // Rebuild the dependency set from the fresh closure so removing a mod also
      // removes its now-orphaned deps; keep a user's version pick where the dep
      // persists, and never re-add a dep the user explicitly removed.
      const next = new Map();
      for (const d of data.deps || []) {
        const k = key(d.platform, d.ref);
        if (suppressed.has(k) || picked.has(k)) continue;
        const prev = deps.get(k);
        const versionId = prev && d.versions.some((v) => v.versionId === prev.versionId) ? prev.versionId : d.versionId;
        next.set(k, { ...d, versionId, dependency: true });
      }
      deps.clear();
      for (const [k, v] of next) deps.set(k, v);
      if (depHintEl) {
        const warn = (data.warnings || []).length ? ` · ${data.warnings.length} skipped` : '';
        depHintEl.classList.remove('text-danger');
        depHintEl.textContent = deps.size
          ? `${deps.size} ${deps.size === 1 ? 'dependency' : 'dependencies'} added${warn}`
          : warn.replace(/^ · /, '');
      }
      renderSelected();
    } catch (err) {
      if (depHintEl && isCurrent()) {
        depHintEl.classList.add('text-danger'); // a failure in faint gray read as a status note
        depHintEl.textContent = err.message || 'The dependency check could not be completed.';
      }
    }
  }

  function versionOptions(m) {
    if (!m.versions || !m.versions.length) return '<option value="">(No Compatible Build)</option>';
    return m.versions
      .map((v) => {
        const nonRelease = v.versionType && v.versionType !== 'release';
        const desc = nonRelease ? ` data-desc="${escapeHtml(capitalize(v.versionType))}"` : '';
        const sel = v.versionId === m.versionId ? ' selected' : '';
        return `<option value="${escapeHtml(v.versionId)}"${desc}${sel}>${escapeHtml(v.name || v.versionNumber)}</option>`;
      })
      .join('');
  }

  function rowHtml(m, isDep) {
    const k = key(m.platform, m.ref);
    const platChip = `<span class="chip shrink-0 text-[11px]">${m.platform === 'curseforge' ? 'CurseForge' : 'Modrinth'}</span>`;
    const depBadge = isDep ? '<span class="badge badge-info">dependency</span>' : '';
    return `
      <div class="flex items-start gap-3 rounded-md border border-line bg-raised p-3" data-key="${escapeHtml(k)}">
        ${packIconHtml(m.iconUrl, 'size-10')}
        <div class="min-w-0 flex-1">
          <div class="flex flex-wrap items-center gap-2">
            <span class="truncate font-semibold">${escapeHtml(m.name)}</span>
            ${depBadge}
            ${platChip}
          </div>
          ${m.description ? `<div class="truncate text-xs text-ink-faint">${escapeHtml(m.description)}</div>` : isDep ? '<div class="text-xs text-ink-faint">Required by your selection</div>' : ''}
          <div class="mt-2 max-w-xs">
            <select class="input" data-modkey="${escapeHtml(k)}" data-label="Version">${versionOptions(m)}</select>
          </div>
        </div>
        <button type="button" class="icon-btn size-7" data-remove="${escapeHtml(k)}" aria-label="Remove ${escapeHtml(m.name)}">
          <svg class="icon size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>
        </button>
      </div>`;
  }

  function renderSelected() {
    const total = picked.size + deps.size;
    if (countEl) countEl.textContent = String(total);
    selectedWrap?.classList.toggle('hidden', total === 0);
    if (!total) {
      selectedEl.innerHTML = '';
      return;
    }
    const rows = [...picked.values()]
      .map((m) => rowHtml(m, false))
      .concat([...deps.values()].map((m) => rowHtml(m, true)));
    selectedEl.innerHTML = rows.join('');
    // Style each freshly-created version <select> (enhanceAll already ran on load).
    selectedEl.querySelectorAll('select[data-modkey]').forEach((el) => enhanceSelect(el));
    filterSelected();
  }

  // A collection brings a hundred mods at once: then there is a field to find one.
  const filterEl = document.getElementById('wz-mods-filter');
  function filterSelected() {
    const many = selectedEl.children.length > 8;
    filterEl.classList.toggle('hidden', !many);
    if (!many) filterEl.value = '';
    const words = filterEl.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    let shown = 0;
    for (const row of selectedEl.children) {
      const m = picked.get(row.dataset.key) || deps.get(row.dataset.key);
      const text = `${m?.name} ${m?.description || ''}`.toLowerCase();
      const hit = words.every((w) => text.includes(w));
      row.classList.toggle('hidden', !hit);
      if (hit) shown += 1;
    }
    document.getElementById('wz-mods-filter-empty').hidden = shown > 0 || !many;
  }
  filterEl.addEventListener('input', filterSelected);

  selectedEl.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-remove]');
    if (btn) removeEntry(btn.dataset.remove);
  });
  selectedEl.addEventListener('change', (e) => {
    const sel = e.target.closest('select[data-modkey]');
    if (!sel) return;
    const k = sel.dataset.modkey;
    const entry = picked.get(k) || deps.get(k);
    if (!entry) return;
    entry.versionId = sel.value;
    if (picked.has(k)) resolveDeps(); // a different build may pull different deps
  });

  function clearSelection(silent) {
    const had = picked.size + deps.size;
    picked.clear();
    deps.clear();
    suppressed.clear();
    if (depHintEl) depHintEl.textContent = '';
    renderSelected();
    if (had && !silent) toast('Selection cleared.', { kind: 'info' });
  }

  refreshLoaderBuilds();
  syncPlatformChips();

  return {
    count: () => picked.size + deps.size,
    clear: () => clearSelection(true),
    depsReady,
    getState: () => ({
      loader,
      mc: mc(),
      loaderVersion: loaderVerSel?.value || '',
      mods: [...picked.values(), ...deps.values()]
        .filter((m) => m.versionId)
        .map((m) => ({ platform: m.platform, ref: m.ref, versionId: m.versionId })),
    }),
  };
}

// ---- From-modpack tab: search → select → pin a version -----------------------

/** Raise the RAM/disk sliders to a pack's minimum - never lower what's already set. */
function raiseResourceFloor(minHeapMb, minQuotaGb) {
  for (const [id, min] of [
    ['wz-ram', minHeapMb],
    ['wz-quota', minQuotaGb],
  ]) {
    const el = document.getElementById(id);
    if (!el) continue;
    // data-zero="off" sliders (the quota slider) treat 0 as "unlimited", not the
    // smallest possible value - raising it to a floor would silently turn a
    // deliberate "no quota" choice into a 20 GB cap, tightening the one setting
    // most likely to matter for GTNH's disk footprint.
    if (el.dataset.zero === 'off' && Number(el.value) === 0) continue;
    if (Number(el.value) < min) {
      el.value = String(min);
      el.dispatchEvent(new Event('input', { bubbles: true })); // refresh the readout
    }
  }
}

// ---- From-modpack "Custom zip": CF export or hand-assembled jar zip ---------

function initZipUpload() {
  const card = document.getElementById('wz-zip-card');
  if (!card) return null;
  const pickBtn = document.getElementById('wz-zip-pick');
  const selectedEl = document.getElementById('wz-zip-selected');
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.zip,.mrpack';
  input.className = 'hidden';
  document.body.appendChild(input);
  let state = null; // { uploadToken, preview, loader, mcVersion, loaderVersion, applyOverrides }

  pickBtn.addEventListener('click', () => input.click());

  // Picking a catalog pack (search result or GTNH) supersedes the zip.
  document.getElementById('wz-pack-results')?.addEventListener('click', (e) => {
    if (e.target.closest('[data-pick]')) clear();
  });
  document.getElementById('wz-gtnh-pick')?.addEventListener('click', clear);

  input.addEventListener('change', async () => {
    if (!input.files.length) return;
    const file = input.files[0];
    input.value = '';
    const restore = setBusy(pickBtn, 'Reading zip…');
    try {
      const fd = new FormData();
      fd.append('file', file);
      const res = await fetch('/api/mods/zip-preview', { method: 'POST', body: fd });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.error || 'Could not read the zip.');
      state = {
        uploadToken: data.uploadToken,
        preview: data.preview,
        loader: data.preview.inferred.loader,
        mcVersion: data.preview.inferred.mcVersion,
        loaderVersion:
          data.preview.type === 'curseforge-pack' || data.preview.type === 'mrpack'
            ? data.preview.pack.loaderVersion || ''
            : '',
        applyOverrides: false,
        nativeLoader: false,
      };
      document.getElementById('wz-pack-selected')?.classList.add('hidden'); // zip replaces any picked pack
      render(file.name);
    } catch (err) {
      toast(err.message, { kind: 'error', timeout: 9000 });
    } finally {
      restore();
    }
  });

  function clear() {
    state = null;
    selectedEl.classList.add('hidden');
    selectedEl.innerHTML = '';
  }

  function render(filename) {
    const p = state.preview;
    const isMrpack = p.type === 'mrpack';
    const isPack = p.type === 'curseforge-pack' || isMrpack;
    const blocked = isPack ? p.items.filter((i) => i.resolved && !i.downloadable).length : 0;
    const unresolved = isPack ? p.items.filter((i) => !i.resolved).length : 0;
    const unidentified = isPack ? 0 : p.items.filter((i) => !i.identity).length;
    const bits = [`${p.items.length} ${isPack ? 'pinned mods' : 'jars'}`];
    if (blocked) bits.push(`${blocked} need manual download`);
    if (unresolved) bits.push(`${unresolved} no longer on CurseForge`);
    if (unidentified) bits.push(`${unidentified} unidentified`);

    selectedEl.classList.remove('hidden');
    selectedEl.innerHTML = `
      <div class="rounded-md border border-grass-700 bg-grass-600/10 p-3">
        <div class="flex flex-wrap items-center gap-3">
          <div class="min-w-0 flex-1">
            <div class="truncate font-semibold" data-role="title"></div>
            <div class="text-xs text-ink-faint" data-role="meta"></div>
          </div>
          <button type="button" class="btn btn-ghost btn-sm shrink-0" data-role="remove">Remove</button>
        </div>
        <div class="mt-3 hidden gap-4 sm:grid-cols-2" data-role="pickers"></div>
        <label class="mt-3 hidden cursor-pointer items-start gap-2 text-xs text-ink-soft" data-role="overrides-row">
          <input type="checkbox" class="msm-check mt-0.5 shrink-0" data-role="overrides">
          <span>Also apply the pack's <b data-role="ovr-count"></b> override files (configs/scripts) after install. Overwritten files are backed up inside the server folder.</span>
        </label>
      </div>`;
    selectedEl.querySelector('[data-role="title"]').textContent = isPack
      ? `${p.pack.name}${p.pack.version ? ` ${p.pack.version}` : ''}`
      : filename;
    selectedEl.querySelector('[data-role="meta"]').textContent = isPack
      ? `${isMrpack ? 'Modrinth modpack (.mrpack)' : 'CurseForge export'}, Minecraft ${p.pack.mcVersion || '?'}, ${p.pack.loader || 'unknown loader'} · ${bits.join(' · ')}`
      : `Custom jar zip · ${bits.join(' · ')}${p.native && p.native.isPreparedServer ? ' · pre-installed server' : ''}`;
    selectedEl.querySelector('[data-role="remove"]').addEventListener('click', clear);

    // Jar zips that carry a complete, pre-installed loader (a locally-prepared
    // server pack) can be created without MSM re-supplying loader versions: pin
    // the container to the build that's already inside the archive.
    if (!isPack && p.native && p.native.isPreparedServer) {
      const nativeRow = document.createElement('label');
      nativeRow.className = 'mt-3 flex cursor-pointer items-start gap-2 text-xs text-ink-soft';
      nativeRow.innerHTML = `
        <input type="checkbox" class="msm-check mt-0.5 shrink-0" data-role="native" ${state.nativeLoader ? 'checked' : ''}>
        <span><b>Use the loader already in this zip.</b> This is a pre-installed server directory, so the panel keeps this server on the included
          ${escapeHtml(p.native.loader || 'loader')} build ${escapeHtml(p.native.loaderVersion || '')} instead of reinstalling one.
          ${p.native.mcVersion ? `Detected Minecraft ${escapeHtml(p.native.mcVersion)}.` : 'Minecraft version is detected from the archive.'}</span>`;
      selectedEl.appendChild(nativeRow);
      nativeRow.querySelector('[data-role="native"]').addEventListener('change', (e) => {
        state.nativeLoader = e.target.checked;
        if (e.target.checked) {
          if (p.native.loader) state.loader = p.native.loader;
          if (p.native.mcVersion) state.mcVersion = p.native.mcVersion;
          if (p.native.loaderVersion) state.loaderVersion = p.native.loaderVersion;
        } else {
          state.loaderVersion = '';
        }
        // Reflect the choice in the manual pickers (when they're rendered): in
        // native mode the detected values win and aren't hand-editable.
        const loaderSel = selectedEl.querySelector('[data-role="loader"]');
        const mcEl = selectedEl.querySelector('[data-role="mc"]');
        if (loaderSel) {
          loaderSel.disabled = e.target.checked;
          loaderSel.value = state.loader || loaderSel.value;
        }
        if (mcEl) {
          mcEl.disabled = e.target.checked;
          if (state.mcVersion) {
            if (mcEl.tagName === 'INPUT') mcEl.value = state.mcVersion;
            else if (![...mcEl.options].some((o) => o.value === state.mcVersion)) {
              mcEl.add(new Option(state.mcVersion, state.mcVersion));
            }
            mcEl.value = state.mcVersion;
          }
        }
      });
    }

    if (isPack && p.overrides && p.overrides.count > 0) {
      const row = selectedEl.querySelector('[data-role="overrides-row"]');
      row.classList.remove('hidden');
      row.classList.add('flex');
      selectedEl.querySelector('[data-role="ovr-count"]').textContent = String(p.overrides.count);
      row.querySelector('[data-role="overrides"]').addEventListener('change', (e) => {
        state.applyOverrides = e.target.checked;
      });
    }

    // Jar zips (and malformed manifests) need the loader/MC confirmed by hand —
    // prefilled from the majority vote across identified jars.
    if (!isPack || !state.loader || !state.mcVersion) {
      const pickers = selectedEl.querySelector('[data-role="pickers"]');
      pickers.classList.remove('hidden');
      pickers.classList.add('grid');
      const loaders = ['fabric', 'forge', 'neoforge', 'quilt', 'paper'];
      const loaderLabels = {
        fabric: 'Fabric',
        forge: 'Forge',
        neoforge: 'NeoForge',
        quilt: 'Quilt',
        paper: 'Paper (plugins)',
      };
      const mcOptions = (p.inferred && p.inferred.mcVersionOptions) || [];
      pickers.innerHTML = `
        <div>
          <label class="label">Mod loader ${state.loader ? '<span class="text-xs font-normal text-ink-faint">(auto-detected)</span>' : ''}</label>
          <select class="input" data-role="loader">
            ${loaders.map((l) => `<option value="${l}" ${l === state.loader ? 'selected' : ''}>${loaderLabels[l]}</option>`).join('')}
          </select>
        </div>
        <div>
          <label class="label">Minecraft version ${state.mcVersion ? '<span class="text-xs font-normal text-ink-faint">(auto-detected)</span>' : ''}</label>
          ${
            mcOptions.length
              ? `<select class="input" data-role="mc">${mcOptions.map((v) => `<option value="${escapeHtml(v)}" ${v === state.mcVersion ? 'selected' : ''}>${escapeHtml(v)}</option>`).join('')}</select>`
              : '<input class="input" data-role="mc" placeholder="e.g. 1.20.1" autocomplete="off">'
          }
        </div>`;
      if (!state.loader) state.loader = loaders[0];
      pickers.querySelector('[data-role="loader"]').addEventListener('change', (e) => {
        state.loader = e.target.value;
      });
      const mcEl = pickers.querySelector('[data-role="mc"]');
      mcEl.addEventListener(mcEl.tagName === 'SELECT' ? 'change' : 'input', (e) => {
        state.mcVersion = e.target.value.trim();
      });
      if (mcEl.tagName === 'INPUT' && state.mcVersion) mcEl.value = state.mcVersion;
    }
  }

  return { getState: () => state, clear };
}

function initPackPicker() {
  const panel = document.getElementById('wz-modpack');
  if (!panel) return null;
  const q = document.getElementById('wz-pack-q');
  const platformsEl = document.getElementById('wz-pack-platforms');
  const resultsEl = document.getElementById('wz-pack-results');
  const selectedEl = document.getElementById('wz-pack-selected');
  const summaryEl = document.getElementById('wz-pack-summary');
  const versionSel = document.getElementById('wz-pack-version');
  const detailsBtn = document.getElementById('wz-pack-details-btn');
  const gtnhBtn = document.getElementById('wz-gtnh-pick');
  const betaRow = document.getElementById('wz-gtnh-beta-row');
  const betaBox = document.getElementById('wz-gtnh-beta');

  gtnhBtn?.addEventListener('click', () => withBusy(gtnhBtn, () => select('gtnh', 'gtnh')));

  // Beta is a pure client-side filter over the already-resolved list: the pin's
  // channel comes from whichever version is actually chosen, so no round trip.
  betaBox?.addEventListener('change', () => {
    if (selection?.platform === 'gtnh') fillVersions(selection.resolved);
  });

  let platform = 'modrinth';
  let lastResults = [];
  let selection = null; // { platform, ref, resolved }
  let syncing = false;

  function syncChips() {
    platformsEl.querySelectorAll('[data-platform]').forEach((b) => {
      b.setAttribute('aria-pressed', String(b.dataset.platform === platform));
    });
  }

  platformsEl.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-platform]');
    if (!btn) return;
    platform = btn.dataset.platform;
    syncChips();
    if (q.value.trim()) search();
  });

  let timer;
  q.addEventListener('input', () => {
    clearTimeout(timer);
    if (!q.value.trim()) {
      resultsEl.classList.add('hidden');
      resultsEl.innerHTML = '';
      return;
    }
    timer = setTimeout(search, 350);
  });

  let searchSeq = 0; // a slow earlier response must not overwrite a newer one
  async function search() {
    const term = q.value.trim();
    if (!term) return;
    // GTNH isn't searchable - /api/packs/search only knows modrinth/curseforge. Fall
    // back to the picker's original default so the request (and the chips) stay truthful.
    if (platform === 'gtnh') {
      platform = 'modrinth';
      syncChips();
    }
    const seq = ++searchSeq;
    resultsEl.classList.remove('hidden');
    resultsEl.innerHTML = '<div class="p-3 text-center text-sm text-ink-faint">Searching…</div>';
    try {
      const res = await fetch(`/api/packs/search?q=${encodeURIComponent(term)}&platform=${platform}`);
      const data = await res.json();
      if (seq !== searchSeq) return;
      if (!res.ok || !data.ok) throw new Error(data.error || friendlyError(res, { action: 'search for modpacks' }));
      lastResults = data.results;
      renderResults();
    } catch (err) {
      if (seq !== searchSeq) return;
      resultsEl.innerHTML = `<div class="p-3 text-center text-sm text-danger">${escapeHtml(err.message)}${platform === 'curseforge' ? ' <a href="/settings" class="text-link hover:underline">Check your API keys.</a>' : ''}</div>`;
    }
  }

  function renderResults() {
    if (!lastResults.length) {
      resultsEl.innerHTML = '<div class="p-3 text-center text-sm text-ink-faint">No modpacks found.</div>';
      return;
    }
    resultsEl.innerHTML = lastResults
      .map(
        (p, i) => `
      <div class="flex items-center gap-2.5 border-b border-line px-2.5 py-2 text-sm last:border-b-0">
        ${packIconHtml(p.iconUrl, 'size-9')}
        <span class="min-w-0 flex-1">
          <span class="block truncate font-medium">${escapeHtml(p.name)}</span>
          <span class="block truncate text-xs text-ink-faint">${escapeHtml(p.description || '')}</span>
        </span>
        <span class="shrink-0 font-mono text-xs text-ink-faint">${formatDownloads(p.downloads)}</span>
        <button type="button" class="btn btn-ghost btn-sm shrink-0" data-details="${i}">Details</button>
        <button type="button" class="btn btn-sm shrink-0" data-pick="${i}">Select</button>
      </div>`
      )
      .join('');
  }

  resultsEl.addEventListener('click', (e) => {
    const detailsBtn2 = e.target.closest('[data-details]');
    if (detailsBtn2) {
      const p = lastResults[Number(detailsBtn2.dataset.details)];
      if (p) showPackDetails({ platform: p.platform, ref: p.ref });
      return;
    }
    const pickBtn = e.target.closest('[data-pick]');
    if (pickBtn) {
      const p = lastResults[Number(pickBtn.dataset.pick)];
      if (p) withBusy(pickBtn, () => select(p.platform, p.ref)); // select() handles its own errors
    }
  });

  // pf defaults to the module-level `platform`, but callers that already have a
  // trustworthy platform (the version-change handler below has selection.platform)
  // must pass it explicitly - `platform` drifts once a GTNH pick is followed by a
  // search (or the platform-chip handler runs), and posting the stale value 404s.
  async function resolve(ref, versionId, pf = platform) {
    const res = await fetch('/api/packs/resolve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform: pf, ref, ...(versionId ? { versionId } : {}) }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || friendlyError(res, { action: 'load that pack' }));
    return data.pack;
  }

  async function select(pf, ref, versionId) {
    platform = pf;
    syncChips();
    selectedEl.classList.remove('hidden');
    summaryEl.innerHTML = '<span class="text-sm text-ink-faint">Resolving pack versions…</span>';
    try {
      const pack = await resolve(ref, versionId);
      selection = { platform: pf, ref: pack.projectRef, resolved: pack };
      const isGtnh = pf === 'gtnh';
      betaRow?.classList.toggle('hidden', !isGtnh);
      betaRow?.classList.toggle('flex', isGtnh);
      // GTNH has no project API behind the details modal - the summary carries
      // a changelog link instead.
      detailsBtn.classList.toggle('hidden', isGtnh);
      if (isGtnh) raiseResourceFloor(6144, 20);
      fillVersions(pack);
      renderSummary();
    } catch (err) {
      selection = null;
      summaryEl.innerHTML = `<span class="text-sm text-danger">${escapeHtml(err.message)}</span>`;
      toast(err.message, { kind: 'error', timeout: 9000 });
    }
  }

  function fillVersions(pack) {
    syncing = true;
    versionSel.innerHTML = '';
    const isGtnh = pack.platform === 'gtnh';
    let versions =
      pack.allVersions && pack.allVersions.length
        ? pack.allVersions
        : [{ id: pack.versionId, name: pack.versionName, type: 'release' }];
    // GTNH betas are listed but hidden until asked for. Never hide the version
    // that is actually selected, or the select would silently jump to another.
    if (isGtnh && !betaBox?.checked) {
      versions = versions.filter((v) => v.type !== 'beta' || v.id === pack.versionId);
    }
    for (const v of versions) {
      const opt = document.createElement('option');
      opt.value = v.id;
      opt.textContent = `${v.name}${v.type && v.type !== 'release' ? ` (${v.type})` : ''}`;
      if (v.date) opt.dataset.desc = String(v.date).slice(0, 10);
      versionSel.appendChild(opt);
    }
    if (![...versionSel.options].some((o) => o.value === pack.versionId)) {
      const opt = document.createElement('option');
      opt.value = pack.versionId;
      opt.textContent = pack.versionName;
      versionSel.insertBefore(opt, versionSel.firstChild);
    }
    versionSel.value = pack.versionId;
    versionSel.dispatchEvent(new Event('change', { bubbles: true })); // sync the styled trigger
    syncing = false;
  }

  let resolveSeq = 0; // rapid version changes: a slow earlier resolve must not win
  versionSel.addEventListener('change', async () => {
    if (syncing || !selection) return;
    const versionId = versionSel.value;
    const seq = ++resolveSeq;
    summaryEl.innerHTML = '<span class="text-sm text-ink-faint">Resolving pack versions…</span>';
    try {
      const pack = await resolve(selection.ref, versionId, selection.platform);
      if (seq !== resolveSeq) return;
      selection.resolved = pack;
      renderSummary();
    } catch (err) {
      if (seq !== resolveSeq) return;
      renderSummary(); // put the previous (still valid) summary back
      toast(err.message, { kind: 'error', timeout: 9000 });
    }
  });

  detailsBtn.addEventListener('click', () => {
    if (selection) showPackDetails({ platform: selection.platform, ref: selection.ref });
  });

  function renderSummary() {
    const p = selection.resolved;
    const bits = [];
    if (p.mcVersion) bits.push(`Minecraft ${escapeHtml(p.mcVersion)}`);
    const loader = (p.loaders || []).find((l) => ['fabric', 'forge', 'neoforge', 'quilt'].includes(l));
    if (loader) bits.push(escapeHtml(capitalize(loader)));
    // Server-resolved so the browser never re-implements the java matrix.
    if (p.javaTag) bits.push(`Java ${escapeHtml(p.javaTag.replace('java', ''))}`);
    const changelog = p.changelogUrl
      ? `<a class="text-link hover:underline" href="${escapeHtml(p.changelogUrl)}" target="_blank" rel="noopener">changelog</a>`
      : '';
    summaryEl.innerHTML = `
      ${packIconHtml(p.iconUrl, 'size-10')}
      <div class="min-w-0 flex-1">
        <div class="truncate font-semibold">${escapeHtml(p.projectName)}</div>
        <div class="text-xs text-ink-faint">${bits.join(' · ') || 'The loader and Minecraft version come from the pack'}. The pack sets the server type and version.</div>
      </div>
      <span class="shrink-0 space-x-2 text-xs">${changelog}</span>
      <span class="chip shrink-0">pinned @ ${escapeHtml(p.versionName)}</span>`;
  }

  return {
    getSelection: () => selection,
    select,
  };
}

// ---- From-mods "Auto-detect": compatibility solver --------------------------

const CHECK_SVG =
  '<svg class="icon size-3.5 shrink-0 text-ok" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>';
const X_SVG =
  '<svg class="icon size-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';

function initSolver({ onApplied = () => {} } = {}) {
  const panel = document.getElementById('wz-solver');
  if (!panel) return;

  const searchInput = document.getElementById('wz-solver-q');
  const resultsEl = document.getElementById('wz-solver-results');
  const chipsEl = document.getElementById('wz-solver-chips');
  const runBtn = document.getElementById('wz-solver-run');
  const hintEl = document.getElementById('wz-solver-hint');
  const resultEl = document.getElementById('wz-solver-result');
  const hiddenInput = document.getElementById('wz-solver-mods');

  const picked = new Map(); // "platform:slug" -> { platform, slug, title, iconUrl }
  const keyOf = (m) => `${m.platform || 'modrinth'}:${m.slug}`;
  let platform = 'modrinth';
  let lastResults = [];
  let solveData = null; // last solve response
  let chosenPair = null; // pair the Apply button will use

  const platformsEl = document.getElementById('wz-solver-platforms'); // absent when no CF key
  platformsEl?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-platform]');
    if (!btn || btn.dataset.platform === platform) return;
    platform = btn.dataset.platform;
    platformsEl.querySelectorAll('[data-platform]').forEach((b) => {
      b.setAttribute('aria-pressed', String(b.dataset.platform === platform));
    });
    if (searchInput.value.trim()) searchInput.dispatchEvent(new Event('input'));
  });

  // Debounced search (Modrinth or CurseForge)
  let timer;
  searchInput.addEventListener('input', () => {
    clearTimeout(timer);
    const term = searchInput.value.trim();
    if (!term) {
      resultsEl.classList.add('hidden');
      resultsEl.innerHTML = '';
      return;
    }
    timer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/solver/search?q=${encodeURIComponent(term)}&platform=${platform}`);
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || friendlyError(res, { action: 'search Modrinth' }));
        lastResults = data.results;
        renderResults();
      } catch (err) {
        toast(err.message || 'The mod search could not be completed. Please try again.', { kind: 'error' });
      }
    }, 300);
  });

  resultsEl.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-add]');
    if (!btn) return;
    const hit = lastResults[Number(btn.dataset.add)];
    if (!hit || picked.has(keyOf(hit))) return;
    if (picked.size >= 25) {
      toast('You can solve up to 25 mods at a time.', { kind: 'error' });
      return;
    }
    picked.set(keyOf(hit), {
      platform: hit.platform || 'modrinth',
      slug: hit.slug,
      title: hit.title,
      iconUrl: hit.iconUrl,
    });
    invalidateResult();
    renderChips();
    renderResults();
  });

  chipsEl.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-remove]');
    if (!btn) return;
    picked.delete(btn.dataset.remove);
    invalidateResult();
    renderChips();
    renderResults();
  });

  runBtn.addEventListener('click', async () => {
    if (!picked.size) return;
    const restore = setBusy(runBtn, 'Solving…');
    hintEl.textContent = "Checking every mod's loaders and versions on Modrinth…";
    try {
      const res = await fetch('/api/solver/solve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projects: [...picked.values()].map((m) => ({ platform: m.platform, ref: m.slug })) }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || friendlyError(res, { action: 'solve compatibility' }));
      solveData = data;
      chosenPair = data.best || data.partial || null;
      renderSolveResult();
      hintEl.textContent = '';
    } catch (err) {
      toast(err.message || 'The compatibility check could not be completed. Please try again.', {
        kind: 'error',
        timeout: 8000,
      });
      hintEl.textContent = 'The compatibility check could not be completed. Try again.';
    } finally {
      restore();
      runBtn.disabled = !picked.size;
    }
  });

  resultEl.addEventListener('click', (e) => {
    const altBtn = e.target.closest('[data-alt]');
    if (altBtn && solveData) {
      const idx = Number(altBtn.dataset.alt);
      chosenPair = idx === -1 ? solveData.best || solveData.partial : solveData.alternatives[idx];
      renderSolveResult();
      return;
    }
    if (e.target.closest('[data-apply]')) applyChoice();
  });

  function invalidateResult() {
    solveData = null;
    chosenPair = null;
    hiddenInput.value = '';
    resultEl.classList.add('hidden');
    resultEl.innerHTML = '';
    hintEl.textContent = picked.size ? '' : 'Add at least one mod to solve.';
  }

  function renderChips() {
    runBtn.disabled = !picked.size;
    chipsEl.innerHTML = '';
    chipsEl.classList.toggle('hidden', !picked.size);
    chipsEl.classList.toggle('flex', !!picked.size);
    for (const mod of picked.values()) {
      const chip = document.createElement('span');
      chip.className =
        'inline-flex items-center gap-1.5 rounded-md border border-line bg-inset py-1 pl-1.5 pr-1 text-xs';
      chip.innerHTML = `
        ${mod.iconUrl ? `<img src="${escapeHtml(mod.iconUrl)}" alt="" class="size-4 rounded-sm">` : ''}
        <span class="max-w-40 truncate">${escapeHtml(mod.title)}</span>
        <button type="button" data-remove="${escapeHtml(keyOf(mod))}" class="grid size-5 place-items-center rounded-sm text-ink-faint transition hover:bg-line hover:text-ink" aria-label="Remove ${escapeHtml(mod.title)}">${X_SVG}</button>`;
      chipsEl.appendChild(chip);
    }
  }

  function renderResults() {
    resultsEl.innerHTML = '';
    if (!lastResults.length) {
      resultsEl.innerHTML = '<div class="p-3 text-center text-sm text-ink-faint">No mods found.</div>';
      resultsEl.classList.remove('hidden');
      return;
    }
    lastResults.forEach((hit, i) => {
      const row = document.createElement('div');
      row.className = 'flex items-center gap-2.5 border-b border-line px-2.5 py-2 text-sm last:border-b-0';
      const added = picked.has(keyOf(hit));
      row.innerHTML = `
        ${hit.iconUrl ? `<img src="${escapeHtml(hit.iconUrl)}" alt="" class="size-8 shrink-0 rounded">` : '<span class="grid size-8 shrink-0 place-items-center rounded bg-inset text-ink-faint">?</span>'}
        <span class="min-w-0 flex-1">
          <span class="block truncate font-medium">${escapeHtml(hit.title)}</span>
          <span class="block truncate text-xs text-ink-faint">${escapeHtml(hit.description || '')}</span>
        </span>
        <span class="shrink-0 font-mono text-xs text-ink-faint">${formatDownloads(hit.downloads)}</span>
        <button type="button" data-add="${i}" class="btn btn-sm shrink-0" ${added ? 'disabled' : ''}>${added ? 'Added' : 'Add'}</button>`;
      resultsEl.appendChild(row);
    });
    resultsEl.classList.remove('hidden');
  }

  function renderSolveResult() {
    if (!solveData) return;
    const total = solveData.perProject.length;
    const pair = chosenPair;
    resultEl.innerHTML = '';
    resultEl.classList.remove('hidden');

    if (!pair) {
      resultEl.innerHTML =
        '<div class="notice notice-danger">No loader has builds for any of these mods. Try removing one and solving again.</div>';
      return;
    }

    const isPartial = !solveData.best;
    const chosenIsBest =
      solveData.best && pair.loader === solveData.best.loader && pair.mcVersion === solveData.best.mcVersion;

    const head = document.createElement('div');
    // Semantic notice tints - these callouts had raw palette borders while
    // sibling callouts on the same page already used the token pairs.
    head.className = isPartial ? 'notice notice-warn block p-4' : 'notice notice-ok block p-4';
    head.innerHTML = `
      <p class="text-xs font-semibold uppercase tracking-wider ${isPartial ? 'text-warn' : 'text-ok'}">${isPartial ? 'Best partial match' : 'Best match'}</p>
      <p class="mt-1 text-lg font-semibold">${escapeHtml(pair.loaderLabel)} on Minecraft ${escapeHtml(pair.mcVersion)}</p>
      <p class="text-sm text-ink-faint">${
        isPartial
          ? `Covers ${solveData.partial.coveredCount} of ${total} mods. No single combination runs all of them.`
          : `All ${total} mod${total === 1 ? '' : 's'} are compatible.`
      }</p>`;
    resultEl.appendChild(head);

    if (solveData.alternatives.length) {
      const alts = document.createElement('div');
      alts.className = 'mt-2 flex flex-wrap items-center gap-1.5';
      const label = document.createElement('span');
      label.className = 'text-xs text-ink-faint';
      label.textContent = 'Also works:';
      alts.appendChild(label);
      if (!chosenIsBest && solveData.best) {
        alts.appendChild(altButton(-1, solveData.best, false));
      }
      solveData.alternatives.forEach((alt, i) => {
        const active = pair.loader === alt.loader && pair.mcVersion === alt.mcVersion;
        if (!active) alts.appendChild(altButton(i, alt, false));
      });
      resultEl.appendChild(alts);
    }

    if (isPartial && solveData.partial.dropped.length) {
      const warn = document.createElement('div');
      warn.className = 'notice notice-warn mt-3 block';
      warn.innerHTML =
        `<p class="mb-1.5 font-semibold text-warn">These mods would be left out:</p>` +
        solveData.partial.dropped
          .map(
            (d) => `
          <p class="text-ink-faint">${escapeHtml(d.title)}: ${
            d.supportedVersions.length
              ? `on ${escapeHtml(solveData.partial.loaderLabel)} it only supports ${d.supportedVersions.map(escapeHtml).join(', ')}`
              : `no ${escapeHtml(solveData.partial.loaderLabel)} builds at all`
          }</p>`
          )
          .join('');
      resultEl.appendChild(warn);
    }

    const list = document.createElement('div');
    list.className = 'mt-3 space-y-1';
    for (const p of solveData.perProject) {
      const row = document.createElement('div');
      row.className = 'flex items-center gap-2 text-sm';
      row.innerHTML = `
        ${p.supported ? CHECK_SVG : `<span class="text-danger">${X_SVG}</span>`}
        ${p.iconUrl ? `<img src="${escapeHtml(p.iconUrl)}" alt="" class="size-5 rounded-sm">` : ''}
        <span class="min-w-0 flex-1 truncate">${escapeHtml(p.title)}</span>
        <span class="shrink-0 font-mono text-xs text-ink-faint">${p.bestOwnVersions.versions.length ? escapeHtml(`${p.bestOwnVersions.loader}: ${p.bestOwnVersions.versions.slice(0, 3).join(', ')}`) : 'no release builds'}</span>`;
      list.appendChild(row);
    }
    resultEl.appendChild(list);

    const applyRow = document.createElement('div');
    applyRow.className = 'mt-3 flex items-center gap-2';
    applyRow.innerHTML = `
      <button type="button" data-apply class="btn btn-primary btn-sm">Apply</button>
      <span class="text-xs text-ink-faint">Sets the loader + version; press "Create &amp; Start" to build the server and install the mods.</span>`;
    resultEl.appendChild(applyRow);
  }

  // Alternatives are always rendered non-active (the active pair is the
  // headline above), so no selected styling is needed here.
  function altButton(idx, alt) {
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.alt = String(idx);
    b.className = 'btn btn-ghost btn-sm text-xs';
    b.textContent = `${alt.loaderLabel} · ${alt.mcVersion}`;
    return b;
  }

  function applyChoice() {
    if (!chosenPair) return;
    // On a partial apply only the covered mods are installed - the dropped ones
    // would not load anyway.
    const usePartial =
      !solveData.best &&
      solveData.partial &&
      chosenPair.loader === solveData.partial.loader &&
      chosenPair.mcVersion === solveData.partial.mcVersion;
    const keys = usePartial ? solveData.partial.coveredKeys : [...picked.keys()];
    const mods = keys.map((k) => {
      const idx = k.indexOf(':');
      return { platform: k.slice(0, idx), ref: k.slice(idx + 1) };
    });
    hiddenInput.value = JSON.stringify(mods);

    const skipped = picked.size - mods.length;
    toast(
      `Applied: ${chosenPair.loaderLabel} on ${chosenPair.mcVersion}. ${mods.length} mod${mods.length === 1 ? '' : 's'} will install after creation${skipped > 0 ? ` (${skipped} incompatible skipped)` : ''}. Press "Create & start".`
    );
    onApplied(chosenPair, mods);
  }
}

function capitalize(s) {
  return typeof s === 'string' && s ? s[0].toUpperCase() + s.slice(1) : s;
}

// Tile/swatch pickers: selection lives in aria-pressed - the .tile/.swatch CSS
// carries the look, so no class juggling (which used to strip the hover
// affordance from whichever tile started selected).
function pickGroup(containerId, dataKey, onPick) {
  const container = document.getElementById(containerId);
  if (!container) return;
  container.addEventListener('click', (e) => {
    const btn = e.target.closest(`[data-${dataKey}]`);
    if (!btn) return;
    for (const b of container.querySelectorAll(`[data-${dataKey}]`)) {
      b.setAttribute('aria-pressed', String(b === btn));
    }
    onPick(btn.dataset[dataKey]);
  });
}
