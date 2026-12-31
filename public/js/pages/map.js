// Map tab: enable/disable BlueMap, plus a probe so the embed never shows the
// proxy's raw error page while the map isn't serving yet.
import { toast } from '../lib/toast.js';
import { friendlyError } from '../lib/errors.js';
import { confirmDialog } from '../lib/confirm.js';
import { setBusy, withBusy } from '../lib/loading.js';

// ---- Probe the map endpoint; swap in the styled placeholder while it's down ----
(() => {
  const frame = document.querySelector('[data-map-frame]');
  const placeholder = document.querySelector('[data-map-placeholder]');
  if (!frame || !placeholder) return;
  // In full size the address bar is this page's: hand a place on the map to the frame.
  if ('mapFull' in frame.dataset && location.hash) frame.src += location.hash;
  let retry = 10000;
  async function probe() {
    let up = false;
    try {
      // GET, not HEAD: the iframe only ever GETs this URL, and BlueMap's
      // bundled webserver isn't guaranteed to implement HEAD - a HEAD-only
      // probe could report "down" forever even once the map is genuinely up.
      up = (await fetch(frame.dataset.src || frame.src, { method: 'GET' })).ok;
    } catch {
      /* down */
    }
    if (up) {
      if (frame.dataset.src) {
        frame.src = frame.dataset.src; // (re)load only once it actually serves
        delete frame.dataset.src;
      }
      frame.classList.remove('hidden');
      placeholder.classList.add('hidden');
      placeholder.classList.remove('grid');
    } else {
      if (!frame.dataset.src) frame.dataset.src = frame.src; // park the URL, blank the frame
      frame.removeAttribute('src');
      frame.classList.add('hidden');
      placeholder.classList.remove('hidden');
      placeholder.classList.add('grid');
      setTimeout(probe, retry);
      retry = Math.min(retry * 1.5, 60000);
    }
  }
  probe();

  // The map's frame has an address of its own that ends soon after this page is
  // gone. Say once a minute that it's still open, and right away after a pause
  // (the computer slept): by then the frame may need a new address.
  let timer = 0;
  async function renew() {
    clearTimeout(timer);
    if (frame.src) {
      try {
        const res = await fetch(`/map/${frame.dataset.serverId}/renew`, { headers: { Accept: 'application/json' } });
        if (res.redirected || !res.ok) return; // signed out, or no longer allowed: the map has ended too
        if (!(await res.json()).renewed) frame.src = `/map/${frame.dataset.serverId}/frame`;
      } catch {
        /* offline for a moment: the next turn asks again */
      }
    }
    timer = setTimeout(renew, 60000);
  }
  timer = setTimeout(renew, 60000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) renew();
  });
})();

// ---- Public link: the switch and address apply on Save ----
(() => {
  document.getElementById('pm-copy')?.addEventListener('click', async () => {
    const href = document.getElementById('pm-link')?.getAttribute('href');
    if (href && window.CD?.copyText && (await window.CD.copyText(new URL(href, location.origin).href))) {
      toast('Public map link copied.');
    }
  });

  const card = document.getElementById('public-map');
  if (!card) return;
  const toggle = document.getElementById('pm-enabled');
  const slugInput = document.getElementById('pm-slug');
  for (const el of [toggle, slugInput]) {
    el.addEventListener('input', () => document.getElementById('pm-dirty').classList.remove('hidden'));
  }
  document.getElementById('pm-save').addEventListener('click', async (e) => {
    const enabled = toggle.checked;
    const slug = slugInput.value.trim();
    const valid = /^[a-z0-9-]{3,40}$/.test(slug);
    // Switching off must work whatever is in the address field.
    if (enabled && !valid) {
      toast('The map address must be 3 to 40 lowercase letters, numbers, or dashes.', { kind: 'error' });
      slugInput.focus();
      return;
    }
    await withBusy(e.currentTarget, 'Saving…', async () => {
      const action = 'save the public map link';
      try {
        const res = await fetch(`/api/servers/${card.dataset.serverId}/integrations/public-map`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(valid ? { enabled, slug } : { enabled }),
        });
        const data = await res.json().catch(() => ({}));
        if (!data.ok) {
          toast(data.error || friendlyError(res, { action }), { kind: 'error', timeout: 8000 });
          return;
        }
        toast(enabled ? 'The public map link is on.' : 'The public map link is off.');
        setTimeout(() => location.reload(), 900);
      } catch (err) {
        toast(friendlyError(err, { action }), { kind: 'error' });
      }
    });
  });
})();

document.addEventListener('click', async (e) => {
  const enableBtn = e.target.closest('[data-map-enable]');
  const disableBtn = e.target.closest('[data-map-disable]');
  if (!enableBtn && !disableBtn) return;
  const id = (enableBtn || disableBtn).dataset.serverId;

  if (enableBtn) {
    const restore = setBusy(enableBtn, 'Installing…');
    toast('Installing BlueMap and allocating the map port…', { kind: 'info' });
    try {
      const res = await fetch(`/api/servers/${id}/map/enable`, { method: 'POST' });
      const data = await res.json();
      if (data.ok) {
        toast('Live map enabled. Restart the server to bring it up.');
        setTimeout(() => location.reload(), 900);
      } else {
        toast(data.error || friendlyError(res, { action: 'enable the live map' }), { kind: 'error', timeout: 9000 });
      }
    } finally {
      restore();
    }
  } else {
    const ok = await confirmDialog({
      title: 'Disable the live map?',
      message: 'Removes BlueMap from this server. Rendered map tiles stay on disk until you delete them from Files.',
      confirmLabel: 'Disable',
      danger: true,
    });
    if (!ok) return;
    const restore = setBusy(disableBtn, 'Disabling…');
    try {
      const res = await fetch(`/api/servers/${id}/map/disable`, { method: 'POST' });
      const data = await res.json();
      if (data.ok) {
        toast('Live map disabled. Applies on the next restart.');
        setTimeout(() => location.reload(), 900);
      } else {
        toast(data.error || friendlyError(res, { action: 'disable the live map' }), { kind: 'error' });
      }
    } finally {
      restore();
    }
  }
});
