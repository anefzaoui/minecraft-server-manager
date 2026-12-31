// Overview tab: keep the "Live usage" card actually live. Subscribes to the
// same stats WebSocket the Metrics tab uses; without this the card showed the
// values from page load under a "Live" heading, forever.
// Also wires the Minecraft version's and the pack card's Change Version… and Unlink Modpack… buttons, and the
// security notice's Update Server Image… button, and keeps the Bedrock address in step.

import { changePackVersion, unlinkPack } from '../lib/packVersion.js';
import { changeMinecraftVersion } from '../lib/mcVersion.js';
import { upgradeServerImage } from '../lib/imageUpgrade.js';

document.querySelector('[data-java-fix]')?.addEventListener('click', async (e) => {
  const { javaFix: serverId, serverName, mc } = e.currentTarget.dataset;
  const message = `${serverName} is rebuilt on the newest server image, which has the fixed Java.`;
  if (await upgradeServerImage({ serverId, serverName, message, mc })) setTimeout(() => location.reload(), 900);
});

// Bedrock asks for the address without the port, so its line follows the address picked above it.
document.getElementById('ov-address')?.addEventListener('change', (e) => {
  const host = document.getElementById('ov-bedrock-host');
  if (host) host.textContent = e.target.value.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
});

// Bedrock asks for the address without the port, so its line follows the address picked above it.
document.getElementById('ov-address')?.addEventListener('change', (e) => {
  const host = document.getElementById('ov-bedrock-host');
  if (host) host.textContent = e.target.value.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
});

const card = document.querySelector('[data-ov-live]');
if (card && card.dataset.running === '1') init(card);

function init(card) {
  const serverId = card.dataset.ovLive;
  const memLimit = Number(card.dataset.memLimit) || 0;
  const cpus = Number(card.dataset.cpus) || 0;
  const cpuLabel = card.querySelector('[data-ov-cpu-label]');
  const cpuBar = card.querySelector('[data-ov-cpu-bar]');
  const memLabel = card.querySelector('[data-ov-mem-label]');
  const memBar = card.querySelector('[data-ov-mem-bar]');

  const METER = ['bg-grass-500', 'bg-gold-400', 'bg-redstone-500'];
  function paint(bar, pct) {
    bar.style.width = `${Math.min(100, Math.round(pct))}%`;
    bar.classList.remove(...METER);
    bar.classList.add(pct >= 95 ? METER[2] : pct >= 80 ? METER[1] : METER[0]);
  }

  let ws = null;
  let delay = 5000;
  let retryTimer = null;
  function connect() {
    clearTimeout(retryTimer);
    retryTimer = null;
    if (document.hidden) return;
    // Never two sockets at once: a reconnect timer still pending when the tab
    // comes back into view would otherwise open a second, orphaned one.
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}/ws/stats/${serverId}`);
    ws.addEventListener('open', () => {
      delay = 5000;
    });
    ws.addEventListener('message', (e) => {
      let msg;
      try {
        msg = JSON.parse(e.data);
      } catch {
        return;
      }
      if (msg.kind !== 'stats') return;
      const memUsedMb = Math.round(msg.memUsedBytes / 1024 / 1024);
      cpuLabel.textContent = `${msg.cpuPct}%${cpus ? ` of ${cpus} cores` : ''}`;
      paint(cpuBar, (msg.cpuPct / (cpus ? cpus * 100 : 100)) * 100);
      if (memLimit) {
        memLabel.textContent = `${memUsedMb} / ${memLimit} MB`;
        paint(memBar, (memUsedMb / memLimit) * 100);
      } else {
        memLabel.textContent = `${memUsedMb} MB`;
      }
    });
    ws.addEventListener('close', () => {
      if (document.hidden) return;
      retryTimer = setTimeout(connect, delay);
      delay = Math.min(delay * 2, 30000);
    });
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) ws?.close();
    else {
      delay = 5000;
      connect();
    }
  });
  connect();
}

document.querySelector('[data-mc-change]')?.addEventListener('click', async (e) => {
  const { mcChange: serverId, serverName } = e.currentTarget.dataset;
  await changeMinecraftVersion({ serverId, serverName });
});

// Pack card: Change Version… opens the shared pack version picker.
document.querySelector('[data-pack-change]')?.addEventListener('click', async (e) => {
  const { packChange: serverId, serverName } = e.currentTarget.dataset;
  await changePackVersion({ serverId, serverName });
});

document.querySelector('[data-pack-unlink]')?.addEventListener('click', async (e) => {
  const { packUnlink: serverId, serverName, packName } = e.currentTarget.dataset;
  if (await unlinkPack({ serverId, serverName, packName })) setTimeout(() => location.reload(), 900);
});
