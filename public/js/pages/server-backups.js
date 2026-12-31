// Server Backups tab: Back Up Now (with real task progress) and this server's
// own retention limits. The rows of the list are pages/backups.js, as on the
// Backups page.
import { toast } from '../lib/toast.js';
import { runTask } from '../lib/progress.js';
import { request } from '../lib/request.js';
import { initRetentionForm } from '../lib/retention.js';

const root = document.querySelector('[data-backups-server]');
if (root) init(root.dataset.backupsServer);

function init(serverId) {
  const reload = () => setTimeout(() => location.reload(), 700);

  // Admin-only: this server's own retention limits (the form only renders for admins).
  const retentionForm = document.querySelector('#bk-retention [data-retention-form]');
  if (retentionForm) {
    initRetentionForm(retentionForm, {
      previewUrl: `/api/servers/${serverId}/backups/retention/preview`,
      saveUrl: `/api/servers/${serverId}/backups/retention`,
      applyUrl: `/api/servers/${serverId}/backups/retention/apply`,
      currentUrl: `/api/servers/${serverId}/backups/retention`,
      scope: 'server',
      onSaved: reload,
    });
  }

  document.getElementById('bk-now')?.addEventListener('click', async () => {
    const shrink = document.getElementById('bk-shrink')?.checked || false;
    try {
      await runTask({
        title: shrink ? 'Backing up, then shrinking the world…' : 'Creating backup…',
        start: () => request('POST', `/api/servers/${serverId}/backups`, shrink ? { shrink } : {}, 'start that backup'),
      });
      toast(shrink ? 'Backup created. World shrink ran if the server was stopped.' : 'Backup created.');
      reload();
    } catch (err) {
      if (err.dismissed) return; // progress hidden - the task tray takes over
      toast(err.message || 'That backup could not be created. Please try again.', { kind: 'error', timeout: 9000 });
    }
  });
}
