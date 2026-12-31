// First-run onboarding wizard: welcome → system checks → create admin →
// optional config (public domain + CurseForge key) → done.
import { toast } from '../lib/toast.js';
import { friendlyError } from '../lib/errors.js';
import { fieldError, showErrors } from '../lib/forms.js';
import { withBusy } from '../lib/loading.js';
import { reveal } from '../lib/motion.js';
import { fillTimezoneSelect, fillCountrySelect } from '../lib/tzPicker.js';

const wizard = document.getElementById('setup-wizard');
if (wizard) init();

function init() {
  const sections = [...wizard.querySelectorAll('[data-step]')];
  const dots = [...wizard.querySelectorAll('[data-dot]')];
  let step = 0;
  let checksLoaded = false;
  let localizationLoaded = false;

  function goTo(i) {
    step = Math.max(0, Math.min(sections.length - 1, i));
    sections.forEach((s) => Number(s.dataset.step) !== step && (s.hidden = true));
    if (sections[step].hidden) reveal(sections[step], true);
    document.getElementById('setup-at').textContent = `Step ${step + 1} of ${sections.length}`;
    dots.forEach((d, di) => d.classList.toggle('bg-grass-500', di <= step));
    dots.forEach((d, di) => d.classList.toggle('bg-line', di > step));
    if (step === 1 && !checksLoaded) loadChecks();
    if (step === 3 && !localizationLoaded) loadLocalization();
    // The box to fill in, or the heading: a screen reader starts at what the step is about.
    (sections[step].querySelector('#setup-admin input') || sections[step].querySelector('h2')).focus();
  }

  wizard.addEventListener('click', (e) => {
    if (e.target.closest('[data-next]')) {
      // Step 3 fields save individually - Continue must not silently discard
      // something typed but never saved.
      if (step === 3) {
        const waiting = unsavedStep3();
        if (Object.keys(waiting).length) {
          showErrors(wizard, waiting);
          return;
        }
      }
      goTo(step + 1);
    } else if (e.target.closest('[data-back]')) goTo(step - 1);
    else if (e.target.closest('[data-recheck]')) loadChecks();
  });

  // ---- Step 3 dirty tracking (domain + CF key) ----
  let savedDomain = '';
  function unsavedStep3() {
    const domain = document.getElementById('su-domain');
    const cf = document.getElementById('su-cf');
    const text = 'Not saved yet. Save it, or clear the field to go on without it.';
    return {
      ...(domain.value.trim() !== savedDomain ? { 'su-domain': text } : {}),
      ...(cf.value.trim() ? { 'su-cf': text } : {}),
    };
  }

  // ---- Step 1: system checks ----
  const ICONS = {
    pass: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="size-5 shrink-0 text-ok"><circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/></svg>',
    warn: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="size-5 shrink-0 text-warn"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>',
    fail: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="size-5 shrink-0 text-danger"><circle cx="12" cy="12" r="10"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/></svg>',
  };
  const list = document.getElementById('checks-list');

  const esc = (s) =>
    String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  const gb = (b) => (b ? `${(b / 1024 ** 3).toFixed(1)} GB` : null);

  function row(level, title, detail) {
    const el = document.createElement('div');
    el.className = 'flex items-start gap-2.5 rounded-md border border-line bg-raised p-2.5';
    el.innerHTML = `${ICONS[level] || ICONS.warn}<div class="min-w-0"><div class="text-sm font-medium">${esc(title)}</div><div class="text-xs text-ink-faint">${detail}</div></div>`;
    return el;
  }

  async function loadChecks() {
    // Continue waits for the first check round - "checks passed" and "checks
    // never ran" must not look identical.
    const continueBtn = sections[1].querySelector('[data-next]');
    if (continueBtn) continueBtn.disabled = true;
    list.innerHTML =
      '<div class="flex items-center gap-2 py-6 text-sm text-ink-faint"><span class="size-4 animate-spin rounded-full border-2 border-line border-t-grass-500"></span> Running checks…</div>';
    let checks;
    try {
      const res = await fetch('/setup/checks', { headers: { Accept: 'application/json' } });
      const data = await res.json();
      if (!data.ok) throw new Error(data.error || 'The system checks could not be run.');
      checks = data.checks;
      checksLoaded = true;
    } catch {
      list.innerHTML =
        '<div class="notice notice-danger text-danger">The system checks could not be run. Press Check Again.</div>';
      return;
    } finally {
      // Docker being down must not trap setup (the panel works without it) -
      // Continue unlocks once a round finished, pass or fail.
      if (continueBtn && checksLoaded) continueBtn.disabled = false;
    }

    list.innerHTML = '';

    // Docker
    const d = checks.docker;
    const dDetail = d.available
      ? `${esc(d.version)} · ${esc(d.os || 'Docker')} · ${d.ncpu ?? '?'} CPUs${gb(d.memTotal) ? ` · ${gb(d.memTotal)} RAM` : ''}`
      : `Not reachable. Creating, starting, and stopping servers stay disabled until Docker is running, but the panel works fine in the meantime.${d.installed === false ? " Docker doesn't appear to be installed." : ' Start Docker, then check again.'}`;
    list.appendChild(row(d.level, 'Docker', dDetail));

    // Node
    const n = checks.node;
    list.appendChild(
      row(n.level, 'Node.js', `${esc(n.version)}${n.level === 'fail' ? `. Needs ${esc(n.required)} or newer.` : ''}`)
    );

    // Data dir
    const dd = checks.dataDir;
    list.appendChild(
      row(
        dd.level,
        'Data folder',
        dd.level === 'pass'
          ? `${esc(dd.path)} is writable.`
          : `${esc(dd.path)} is not writable. Fix the folder permissions.`
      )
    );

    // Session secret
    const s = checks.sessionSecret;
    const sDetail =
      s.level === 'pass'
        ? "A strong secret is set. If you didn't provide one, the panel generated it and saved it to your data folder. It signs sessions and encrypts stored keys."
        : 'The panel secret is weak. Use at least 16 random characters, or leave it blank to let the panel generate one. Changing it later invalidates stored server passwords.';
    list.appendChild(row(s.level, 'Session secret', sDetail));
  }

  // ---- Step 2: create admin ----
  const adminForm = document.getElementById('setup-admin');
  const adminError = document.getElementById('admin-error');
  adminForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    adminError.classList.add('hidden');
    const btn = adminForm.querySelector('button[type="submit"]');
    await withBusy(btn, 'Creating…', async () => {
      let data;
      try {
        const res = await fetch('/setup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            username: document.getElementById('su-user').value.trim(),
            password: document.getElementById('su-pass').value,
            // Present only on an exposed-bind first run (see setup.hbs).
            pin: document.getElementById('su-pin') ? document.getElementById('su-pin').value.trim() : undefined,
          }),
        });
        data = await res.json();
      } catch {
        adminError.textContent = friendlyError(null, { action: 'create the account' });
        adminError.classList.remove('hidden');
        return;
      }
      const about =
        data.field && document.getElementById({ username: 'su-user', password: 'su-pass', pin: 'su-pin' }[data.field]);
      if (!data.ok && about) {
        showErrors(adminForm, { [about.id]: data.error });
        return;
      }
      if (!data.ok) {
        adminError.textContent = data.error || 'Could not create the account.';
        adminError.classList.remove('hidden');
        return;
      }
      // Admin created and signed in - advance (no going back past this point).
      goTo(3);
    });
  });

  // ---- Step 3: optional config (domain + CurseForge key), both authed now ----
  document.getElementById('su-domain-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('su-domain-save');
    const publicHost = document.getElementById('su-domain').value.trim();
    await withBusy(btn, 'Saving…', async () => {
      const data = await post('/api/settings', { publicHost }, 'su-domain');
      if (data) {
        savedDomain = data.publicHost || '';
        document.getElementById('su-domain').value = savedDomain;
        fieldError(document.getElementById('su-domain'));
        toast(publicHost ? `Public domain set to ${data.publicHost}.` : 'Public domain cleared.');
      }
    });
  });

  document.getElementById('su-cf-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('su-cf-save');
    const key = document.getElementById('su-cf').value.trim();
    if (!key) {
      showErrors(wizard, { 'su-cf': 'Paste a key first, or go on without one.' });
      return;
    }
    await withBusy(btn, 'Checking…', async () => {
      const data = await post('/api/keys/curseforge', { key }, 'su-cf');
      if (data) {
        toast('Key verified with CurseForge and saved (encrypted).');
        const cf = document.getElementById('su-cf');
        cf.value = '';
        // Reflect the stored state - an emptied field with an example
        // placeholder read as "nothing saved".
        cf.placeholder = 'Stored. Paste a new key to replace it.';
      }
    });
  });

  // ---- Step 3: time zone & region (auto-detected, editable) ----
  async function loadLocalization() {
    localizationLoaded = true;
    const tzSel = document.getElementById('su-tz');
    const ccSel = document.getElementById('su-country');
    let loc = {
      timezone: '',
      country: '',
      systemTimezone: '',
      systemCountry: '',
      timezoneAuto: true,
      countryAuto: true,
    };
    try {
      const res = await fetch('/api/settings/localization', { headers: { Accept: 'application/json' } });
      const data = await res.json();
      if (data.ok) loc = data.localization;
    } catch {
      /* fall back to system defaults below */
    }
    fillTimezoneSelect(tzSel, loc.timezoneAuto ? 'auto' : loc.timezone, loc.systemTimezone);
    fillCountrySelect(ccSel, loc.countryAuto ? 'auto' : loc.country, loc.systemCountry);
  }

  document.getElementById('su-loc-save').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    await withBusy(btn, 'Saving…', async () => {
      const data = await post('/api/settings/localization', {
        timezone: document.getElementById('su-tz').value,
        country: document.getElementById('su-country').value,
      });
      if (data) toast(`Time zone set to ${data.localization.timezone}.`);
    });
  });

  /** `field`: the id of the field a refusal is about. */
  async function post(url, body, field = '') {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok || data.ok === false) {
        const text = data.error || friendlyError(res, { action: 'save that setting' });
        if (field) showErrors(wizard, { [field]: text });
        else toast(text, { kind: 'error', timeout: 8000 });
        return null;
      }
      return data;
    } catch {
      toast(friendlyError(null, { action: 'save that setting' }), { kind: 'error' });
      return null;
    }
  }

  goTo(0);
}
