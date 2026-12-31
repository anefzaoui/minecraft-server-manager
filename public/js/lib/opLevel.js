// The choice of an operator's level, on the Players tab and on a player's own page.
import { openModal } from './modal.js';

/**
 * @param {{ name: string, level?: number | string, onApply: (level: number) => Promise<unknown> }} options
 *   level: the one the player has. onApply may answer false to keep the dialog open.
 */
export function askOpLevel({ name, level, onApply }) {
  const content = document.createElement('div');
  content.innerHTML = `
      <label class="label">Permission level</label>
      <select class="input" data-f="level" data-label="Op permission level">
        <option value="1">1 (Bypass Spawn Protection)</option>
        <option value="2">2 (Command Blocks and Most Commands)</option>
        <option value="3">3 (Player Management: Kick, Ban, Op)</option>
        <option value="4">4 (Full Access, Including Stop and Save-All)</option>
      </select>
      <p class="mt-2 text-xs text-ink-faint">Levels below 4 take effect after the next restart of a running server.</p>`;
  const select = content.querySelector('select');
  select.value = String(level || 4);
  openModal({
    title: `Operator Level for ${name}`,
    content,
    size: 'sm',
    actions: [
      { label: 'Cancel', kind: 'ghost' },
      { label: 'Apply', kind: 'primary', busyLabel: 'Applying…', onClick: () => onApply(Number(select.value)) },
    ],
  });
}
