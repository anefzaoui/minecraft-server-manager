// Says that a copy is done, and what it left behind. The pages reload after a copy,
// which would take a toast along, so a list of what is missing waits until it was read.
import { openModal } from './modal.js';
import { toast } from './toast.js';

/**
 * @param {string} done the sentence for a copy that worked
 * @param {string | null | undefined} leftOut the server's sentence, or nothing when the copy is complete
 * @param {() => void} next runs right away for a complete copy, otherwise once the dialog is closed
 */
export function copyDone(done, leftOut, next) {
  if (!leftOut) {
    toast(done);
    next();
    return;
  }
  const content = document.createElement('div');
  content.className = 'space-y-2 break-words text-sm';
  for (const text of [done, leftOut]) content.append(Object.assign(document.createElement('p'), { textContent: text }));
  // Behind the dialog the copy was started from, which closes first.
  setTimeout(() =>
    openModal({
      title: 'Some Links Were Left Out',
      content,
      actions: [{ label: 'OK', kind: 'primary' }],
      onClose: next,
    })
  );
}
