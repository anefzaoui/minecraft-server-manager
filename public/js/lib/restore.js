// The confirmation before a backup is restored, for the Backups page and a
// server's Backups tab. A backup brings the world back but not the server's
// version setting, so when the two differ the dialog says what would happen
// to the world, and offers to set the server to the backup's version.

import { confirmDialog } from './confirm.js';

/** What a different version means, or '' when there is nothing to say. */
function versionWarning(v, serverName) {
  if (v.order === 'same') return '';
  if (v.order === 'unknown' || !v.backup) {
    return v.backup
      ? `This backup's world is from Minecraft ${v.backup}, and the panel can't tell whether ${serverName} runs a newer or an older version.`
      : "The panel can't tell which Minecraft version this backup's world is from. Check that it fits the server before you start it.";
  }
  if (v.order === 'older') {
    return `This backup's world is from Minecraft ${v.backup}, and ${serverName} is on ${v.server}. The next start would convert the world to ${v.server}, and it can't go back.`;
  }
  return `This backup's world is from Minecraft ${v.backup}, and ${serverName} is on ${v.server}. Minecraft can't open a world on an older version.`;
}

/**
 * Resolves with null (cancelled), or the body for the restore request.
 * `dialog` is what confirmDialog takes.
 */
export async function confirmRestore({ serverId, serverName, backupId, dialog }) {
  const found = await fetch(
    `/api/servers/${encodeURIComponent(serverId)}/backups/${encodeURIComponent(backupId)}/version`
  )
    .then((res) => (res.ok ? res.json() : null))
    .catch(() => null);
  const version = found || { order: 'unknown', backup: null };
  const warning = versionWarning(version, serverName);
  const extra = [];
  let box = null;
  if (warning) {
    const notice = document.createElement('p');
    notice.className = 'notice notice-warn text-xs break-words';
    notice.textContent = version.backup && version.locked ? `${warning} ${version.locked}` : warning;
    extra.push(notice);
  }
  if (warning && version.backup && version.canSet) {
    const label = document.createElement('label');
    label.className = 'flex items-start gap-2.5';
    box = document.createElement('input');
    box.type = 'checkbox';
    box.className = 'msm-check mt-0.5';
    box.checked = true;
    const text = document.createElement('span');
    text.textContent = `Set the Server to Minecraft ${version.backup}`;
    label.append(box, text);
    extra.push(label);
  } else if (warning && version.backup && !version.locked) {
    const ask = document.createElement('p');
    ask.className = 'text-xs text-ink-soft';
    ask.textContent = `Before it starts, ask somebody who can change this server's settings to set it to ${version.backup}.`;
    extra.push(ask);
  }
  if (!(await confirmDialog({ ...dialog, extra }))) return null;
  return { setVersion: Boolean(box && box.checked) };
}
