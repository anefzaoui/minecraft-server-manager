// Advanced Docker settings UI: container name/network inputs, extra port/bind
// repeaters, and the "Preview as YAML" modal round trip. Shared by the create
// wizard (pre-creation, POST /api/docker/preview) and the server Settings tab
// (post-creation, GET /api/servers/:id/docker-spec) - same fields and Apply
// flow, only how the preview YAML is fetched differs.
import { toast } from './toast.js';
import { openModal } from './modal.js';
import { enhanceSelect } from './select.js';
import { joinPortRows, splitPortRow } from './portRows.js';
import { missingPorts, portRowHint, rowMeantFor } from './portHints.js';

const REMOVE_ICON_SVG =
  '<svg class="icon size-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';

/**
 * @param {object} ids - element ids: name, network, ports, binds, portAdd, bindAdd, previewBtn,
 *   and portOffers (optional): where to offer the ports of installed mods
 * @param {{ needed?: import('./portHints.js').NeededPort[] }} [opts] - the ports installed mods need
 *
 * The card these ids live in is admin-only markup - for other roles every
 * element is absent (and the endpoints 403), so all DOM access and the
 * networks fetch degrade to no-ops rather than assuming the elements exist.
 */
export function initDockerSettings(ids, { needed = [] } = {}) {
  const nameInput = document.getElementById(ids.name);
  const networkInput = document.getElementById(ids.network);
  const networkList = networkInput?.list; // the <datalist> its `list` attribute names
  const portsWrap = document.getElementById(ids.ports);
  const bindsWrap = document.getElementById(ids.binds);
  const offersWrap = document.getElementById(ids.portOffers);

  // The network is free text with a datalist of existing networks for
  // autocomplete: a brand-new name is valid (createContainer creates bridge
  // networks on demand), so it must not be constrained to closed options.
  if (networkList)
    fetch('/api/docker/networks')
      .then((res) => res.json())
      .then((data) => {
        if (!data.ok) return;
        for (const net of data.networks) {
          const opt = document.createElement('option');
          opt.value = net.name;
          networkList.appendChild(opt);
        }
      })
      .catch(() => {}); // Docker unreachable - free-text entry still works

  function addPortRow(value = {}) {
    const row = document.createElement('div');
    row.className = 'flex flex-wrap items-center gap-2';
    row.dataset.portRow = '';
    row.innerHTML = `
      <input class="input w-28 font-mono" type="number" min="1024" max="65535" placeholder="Host port" data-port-host>
      <span class="text-ink-faint">&rarr;</span>
      <input class="input w-28 font-mono" type="number" min="1" max="65535" placeholder="Container port" data-port-container>
      <select class="input w-32" data-port-proto><option value="tcp">TCP</option><option value="udp">UDP</option><option value="both">TCP + UDP</option></select>
      <input class="input min-w-32 flex-1" placeholder="Label (optional)" data-port-label>
      <button type="button" class="icon-btn shrink-0 hover:text-danger" aria-label="Remove port mapping">${REMOVE_ICON_SVG}</button>
      <p class="help mt-0 hidden w-full" data-port-hint aria-live="polite"></p>`;
    row.querySelector('[data-port-host]').value = value.hostPort || '';
    row.querySelector('[data-port-container]').value = value.containerPort || '';
    row.querySelector('[data-port-proto]').value = value.protocol || 'tcp';
    row.querySelector('[data-port-label]').value = value.label || '';
    row.querySelector('button').addEventListener('click', () => {
      row.remove();
      refreshPortHints();
    });
    portsWrap.appendChild(row);
    enhanceSelect(row.querySelector('[data-port-proto]'));
    return row;
  }

  const portRows = () => [...(portsWrap?.querySelectorAll('[data-port-row]') || [])];
  const readPortRow = (row) => ({
    hostPort: Number(row.querySelector('[data-port-host]').value),
    containerPort: Number(row.querySelector('[data-port-container]').value),
    protocol: row.querySelector('[data-port-proto]').value,
  });

  /** Bring every row's hint, and the offers for installed mods, in line with what the rows say now. */
  function refreshPortHints() {
    for (const row of portRows()) {
      const hint = portRowHint(readPortRow(row), needed);
      const el = row.querySelector('[data-port-hint]');
      const text = hint ? hint.text : '';
      if (el.textContent !== text) el.textContent = text; // said once, not on every key
      el.className = `help mt-0 w-full ${hint ? (hint.warn ? 'text-warn' : '') : 'hidden'}`;
    }
    if (!offersWrap) return;
    offersWrap.replaceChildren(...missingPorts(portRows().map(readPortRow), needed).map(offerFor));
  }

  /** A mod's missing port, as a notice with the button that adds it. */
  function offerFor(need) {
    const port = `${need.hostPort} (${need.protocol.toUpperCase()})`;
    const notice = document.createElement('div');
    notice.className = `notice ${need.taken ? 'notice-warn' : 'notice-info'} flex-wrap items-center text-xs`;
    const text = document.createElement('div');
    text.className = 'min-w-48 flex-1';
    notice.append(text);
    if (need.taken) {
      text.textContent = `${need.name} needs port ${port}, but that port is already in use on this machine. Give the mod another port in ${need.config || 'its config file'}, restart the server, and come back here.`;
      return notice;
    }
    text.textContent = `${need.name} is installed and needs port ${port}. No row leads players to it yet.`;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn btn-sm shrink-0';
    button.textContent = `Add Port ${port}`;
    button.addEventListener('click', () => {
      addNeededPort(need);
      toast(`Port ${port} is filled in for ${need.name}. Save to use it.`);
    });
    notice.append(button);
    return notice;
  }

  /** Put a mod's port in the row that was meant for it, or in a new one. */
  function addNeededPort(need) {
    const rows = portRows();
    const at = rowMeantFor(rows.map(readPortRow), need);
    const old = rows[at];
    const label = old?.querySelector('[data-port-label]').value.trim() || need.name;
    const value = { hostPort: need.hostPort, containerPort: need.containerPort, protocol: need.protocol, label };
    const row = addPortRow(value);
    if (old) old.replaceWith(row);
    const input = row.querySelector('[data-port-host]');
    input.dispatchEvent(new Event('input', { bubbles: true })); // unsaved changes, and the hints
    input.focus();
  }

  for (const type of ['input', 'change']) portsWrap?.addEventListener(type, refreshPortHints);

  function addBindRow(value = {}) {
    const row = document.createElement('div');
    row.className = 'flex flex-wrap items-center gap-2';
    row.dataset.bindRow = '';
    row.innerHTML = `
      <input class="input min-w-40 flex-1 font-mono text-xs" placeholder="Host path (e.g. /opt/msm/extra/geyser)" data-bind-host>
      <span class="text-ink-faint">&rarr;</span>
      <input class="input min-w-32 flex-1 font-mono text-xs" placeholder="Container path" data-bind-container>
      <select class="input w-20" data-bind-mode><option value="rw">RW</option><option value="ro">RO</option></select>
      <button type="button" class="icon-btn shrink-0 hover:text-danger" aria-label="Remove volume bind">${REMOVE_ICON_SVG}</button>`;
    row.querySelector('[data-bind-host]').value = value.hostPath || '';
    row.querySelector('[data-bind-container]').value = value.containerPath || '';
    row.querySelector('[data-bind-mode]').value = value.mode || 'rw';
    row.querySelector('button').addEventListener('click', () => row.remove());
    bindsWrap.appendChild(row);
    enhanceSelect(row.querySelector('[data-bind-mode]'));
  }

  document.getElementById(ids.portAdd)?.addEventListener('click', () => addPortRow());
  document.getElementById(ids.bindAdd)?.addEventListener('click', () => addBindRow());

  /**
   * The first extra port or folder row that is only half filled in, as a sentence to
   * show, or null. Such a row used to be dropped without a word.
   */
  function halfFilled() {
    const half = (row, a, b) => !row.querySelector(a).value.trim() !== !row.querySelector(b).value.trim();
    for (const row of portsWrap?.querySelectorAll('[data-port-row]') || []) {
      if (!half(row, '[data-port-host]', '[data-port-container]')) continue;
      row.querySelector('[data-port-host]').value.trim()
        ? row.querySelector('[data-port-container]').focus()
        : row.querySelector('[data-port-host]').focus();
      return 'An extra port needs both numbers: the port on this machine and the port in the server.';
    }
    for (const row of bindsWrap?.querySelectorAll('[data-bind-row]') || []) {
      if (half(row, '[data-bind-host]', '[data-bind-container]'))
        return 'An extra folder needs both paths: the one on this machine and the one in the server.';
    }
    return null;
  }

  function readPortRows() {
    if (!portsWrap) return [];
    return portRows()
      .map((row) => ({
        ...readPortRow(row),
        label: row.querySelector('[data-port-label]').value.trim() || undefined,
      }))
      .filter((p) => p.hostPort && p.containerPort)
      .flatMap(splitPortRow);
  }

  function readBindRows() {
    if (!bindsWrap) return [];
    return [...bindsWrap.querySelectorAll('[data-bind-row]')]
      .map((row) => ({
        hostPath: row.querySelector('[data-bind-host]').value.trim(),
        containerPath: row.querySelector('[data-bind-container]').value.trim(),
        mode: row.querySelector('[data-bind-mode]').value,
      }))
      .filter((b) => b.hostPath && b.containerPath);
  }

  function seed({ containerName, networkName, extraPorts, extraBinds } = {}) {
    if (nameInput) nameInput.value = containerName || '';
    if (networkInput) networkInput.value = networkName || '';
    if (portsWrap) {
      portsWrap.innerHTML = '';
      joinPortRows(extraPorts).forEach((row) => addPortRow(row));
      refreshPortHints();
    }
    if (bindsWrap) {
      bindsWrap.innerHTML = '';
      (extraBinds || []).forEach(addBindRow);
    }
  }

  /**
   * Collect the 4 override fields as a plain object.
   * By default omits empty ones (right for creation - nothing to clear yet).
   * Pass forUpdate: true (Settings tab) to always include all 4, so an emptied
   * field is sent as '' / [] and actually clears the stored value, instead of
   * being silently dropped from the PATCH body.
   */
  function collectOverrides({ forUpdate = false } = {}) {
    const out = {};
    const name = nameInput?.value.trim() || '';
    if (name || forUpdate) out.containerName = name;
    const network = networkInput?.value.trim() || '';
    if (network || forUpdate) out.networkName = network;
    const extraPorts = readPortRows();
    if (extraPorts.length || forUpdate) out.extraPorts = extraPorts;
    const extraBinds = readBindRows();
    if (extraBinds.length || forUpdate) out.extraBinds = extraBinds;
    return out;
  }

  /** fetchYaml(): Promise<string> - how to obtain the preview text for this context. */
  function openPreview(fetchYaml) {
    const btn = document.getElementById(ids.previewBtn);
    btn?.addEventListener('click', async () => {
      let yamlText;
      try {
        yamlText = await fetchYaml();
      } catch (err) {
        toast(err.message || 'The panel could not build the preview. Please try again.', { kind: 'error' });
        return;
      }
      const content = document.createElement('div');
      content.innerHTML =
        '<textarea class="input h-96 w-full resize-y font-mono text-xs leading-relaxed" spellcheck="false"></textarea>';
      const textarea = content.querySelector('textarea');
      textarea.value = yamlText;
      openModal({
        title: 'Advanced Docker Settings Preview',
        content,
        size: 'lg',
        actions: [
          { label: 'Cancel', kind: 'ghost' },
          {
            label: 'Apply',
            kind: 'primary',
            onClick: async () => {
              const res = await fetch('/api/docker/preview/parse', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ yaml: textarea.value }),
              });
              const data = await res.json();
              if (!res.ok || !data.ok) {
                toast(data.error || "That YAML couldn't be read. Check the syntax and try again.", {
                  kind: 'error',
                  timeout: 9000,
                });
                return false;
              }
              seed(data.spec);
              toast('Docker settings updated from the preview.');
            },
          },
        ],
      });
      textarea.focus();
    });
  }

  return { seed, halfFilled, collectOverrides, openPreview };
}
