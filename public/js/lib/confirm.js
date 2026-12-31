// Confirmation dialogs built on the modal core.
//
// confirmDialog({ title, message, detail, extra, confirmLabel, danger, requireText })
//   -> Promise<boolean>, once the dialog is closed and the focus is back on the
//      button that opened it, so what happens next (busy, a row that goes) can keep it
// extra: elements to show under the text (a notice, a checkbox the caller reads).
// requireText: the user must type this exact string to enable the confirm
// button (used for destructive actions like server deletion).

import { openModal } from './modal.js';
import { escapeHtml } from './format.js';
import { fieldError } from './forms.js';

export function confirmDialog({
  title = 'Are you sure?',
  message = '',
  detail = '',
  extra = [],
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  danger = false,
  requireText = null,
} = {}) {
  return new Promise((resolve) => {
    let confirmed = false;

    const content = document.createElement('div');
    content.className = 'space-y-3 text-sm';
    if (message) {
      const p = document.createElement('p');
      p.textContent = message;
      content.appendChild(p);
    }
    if (detail) {
      const d = document.createElement('div');
      d.className = 'rounded-md border border-line bg-raised p-2.5 text-xs text-ink-soft';
      d.textContent = detail;
      content.appendChild(d);
    }

    content.append(...extra);

    let input = null;
    const mismatch = () => {
      fieldError(input, "That name doesn't match.");
      input.focus();
    };
    if (requireText) {
      const wrap = document.createElement('div');
      const label = document.createElement('label');
      label.className = 'label';
      label.innerHTML = `Type <b class="font-mono">${escapeHtml(requireText)}</b> to confirm`;
      input = document.createElement('input');
      input.className = 'input mt-1 font-mono';
      input.autocomplete = 'off';
      input.spellcheck = false;
      input.dataset.noGuard = '';
      label.append(input); // the label names the field
      wrap.append(label);
      content.appendChild(wrap);
    }

    const modal = openModal({
      title,
      content,
      size: 'sm',
      onClose: () => resolve(confirmed),
      actions: [
        { label: cancelLabel, kind: 'ghost' },
        {
          label: confirmLabel,
          kind: danger ? 'danger' : 'primary',
          onClick: () => {
            if (input && input.value !== requireText) {
              mismatch();
              return false; // keep open
            }
            confirmed = true;
          },
        },
      ],
    });

    if (input) {
      const confirmBtn = modal.el.querySelector('.btn-danger, .btn-primary');
      confirmBtn.disabled = true;
      input.addEventListener('input', () => {
        confirmBtn.disabled = input.value !== requireText;
      });
      // Enter in the field confirms once the name matches (and shows the
      // mismatch hint when it doesn't) - typing the name then hitting Enter
      // previously did nothing.
      input.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        if (confirmBtn.disabled) {
          mismatch();
          return;
        }
        confirmBtn.click();
      });
    }
  });
}
