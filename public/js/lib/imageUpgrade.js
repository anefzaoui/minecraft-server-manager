// Rebuild a server on the newest server image: confirm, run the task, say how it
// went. Resolves true once the server runs on the new image. Shared by the Updates
// page and the security notice on the Overview.

import { toast } from './toast.js';
import { confirmDialog } from './confirm.js';
import { runTask } from './progress.js';
import { friendlyError } from './errors.js';

/** `mc` is the server's version as shown: one on LATEST also moves on whenever it is started. */
export async function upgradeServerImage({ serverId, serverName, message, mc = '' }) {
  const version = /^LATEST\b/.test(mc)
    ? 'It does not change the version setting. This server is on LATEST though, so it installs a newer Minecraft version on any start, this one included, when there is one.'
    : 'It does not change the Minecraft version.';
  const ok = await confirmDialog({
    title: 'Update the server image?',
    message: `${message} ${version}`,
    detail: 'Your world and files are untouched; only the container is replaced. The server is briefly offline.',
    confirmLabel: 'Update Now',
  });
  if (!ok) return false;
  try {
    const result = await runTask({
      title: `Updating the server image on ${serverName}…`,
      start: () => startUpgrade(serverId),
    });
    if (result && result.ok === false) {
      toast(result.error || 'The image update could not be completed. Please try again.', {
        kind: 'error',
        timeout: 12000,
      });
      return false;
    }
    toast('Server image updated.');
    return true;
  } catch (err) {
    if (err.dismissed) return false; // progress hidden - the task tray takes over
    toast(err.message || 'The image update could not be completed. Please try again.', {
      kind: 'error',
      timeout: 12000,
    });
    return false;
  }
}

async function startUpgrade(serverId) {
  const res = await fetch(`/api/servers/${serverId}/image/upgrade`, { method: 'POST' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || friendlyError(res, { action: 'start that update' }));
  }
  return data.taskId;
}
