// Task progress modal: polls /api/tasks/:id and renders a REAL progress bar
// (step label, percent when known, recent log lines). Replaces fake pulse bars.
//
// runTask({ title, start }) - start() must return a task id (string) or an
// object {taskId}. Resolves with the task's result, rejects on failure.
// cancel: { label, run(taskId) } adds a button that asks the panel to end the
// task; the task itself then finishes with whatever result its cancel gives.

import { openModal } from './modal.js';
import { toast } from './toast.js';
import { setBusy } from './loading.js';

export function runTask({ title, start, cancel, pollMs = 700 }) {
  return new Promise((resolve, reject) => {
    const content = document.createElement('div');
    content.className = 'space-y-3 text-sm';
    content.innerHTML = `
      <p data-step class="font-medium">Starting…</p>
      <div class="meter"><div data-bar class="bg-grass-500 transition-[width]" style="width:3%"></div></div>
      <p data-detail class="text-xs text-ink-faint"></p>
      <pre data-logs class="console hidden max-h-32 overflow-y-auto whitespace-pre-wrap text-[11px]"></pre>`;
    let closed = false;
    let settled = false;
    // Dismissing the modal must SETTLE the promise - a pending-forever promise
    // leaves the launching flow dead (no toast, no redirect) and its trigger
    // button re-clickable. Callers check err.dismissed to skip error toasts.
    const modal = openModal({
      title,
      content,
      size: 'sm',
      onClose: () => {
        closed = true;
        if (!settled) {
          settled = true;
          toast('This keeps running in the background. Follow it from the tasks tray in the top bar.', {
            kind: 'info',
          });
          reject(Object.assign(new Error('Progress dismissed'), { dismissed: true }));
        }
      },
    });
    const stepEl = content.querySelector('[data-step]');
    const barEl = content.querySelector('[data-bar]');
    const detailEl = content.querySelector('[data-detail]');
    const logsEl = content.querySelector('[data-logs]');

    let creep = 3; // gentle creep while total is unknown, so it never looks frozen

    (async () => {
      let taskId;
      try {
        const started = await start();
        taskId = typeof started === 'string' ? started : started.taskId;
        if (!taskId) throw new Error('The panel did not start that task. Please try again in a moment.');
      } catch (err) {
        settled = true;
        modal.close();
        reject(err);
        return;
      }

      if (cancel) {
        const cancelRow = document.createElement('div');
        cancelRow.className = 'flex justify-end';
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn btn-sm';
        btn.textContent = cancel.label;
        btn.addEventListener('click', async () => {
          const restore = setBusy(btn, 'Cancelling…');
          try {
            await cancel.run(taskId); // stays busy until the task has ended
          } catch (err) {
            restore();
            toast(err.message, { kind: 'error' });
          }
        });
        cancelRow.append(btn);
        content.append(cancelRow);
      }

      const poll = async () => {
        if (closed) return; // user dismissed - task keeps running server-side
        let data;
        try {
          const res = await fetch(`/api/tasks/${taskId}`);
          data = await res.json();
        } catch {
          setTimeout(poll, pollMs * 2);
          return;
        }
        if (!data.ok) {
          settled = true;
          modal.close();
          reject(new Error(data.error || 'The panel lost track of that task. Check the tasks tray, then try again.'));
          return;
        }
        const t = data.task;
        // Byte-format only byte-shaped totals; a count-based task (files,
        // chunks…) opts out with unit:'count' and gets plain numbers.
        const val = t.unit === 'count' ? (n) => Number(n).toLocaleString() : fmt;
        stepEl.textContent = t.step || t.title;
        if (t.percent != null) {
          barEl.style.width = `${Math.max(3, t.percent)}%`;
          detailEl.textContent = t.total ? `${val(t.current)} / ${val(t.total)} (${t.percent}%)` : '';
        } else {
          creep = Math.min(90, creep + 1.5);
          barEl.style.width = `${creep}%`;
          detailEl.textContent = `${Math.round(t.elapsedMs / 1000)}s elapsed`;
        }
        if (t.logs && t.logs.length) {
          logsEl.classList.remove('hidden');
          logsEl.textContent = t.logs.join('\n');
          logsEl.scrollTop = logsEl.scrollHeight;
        }
        if (t.state === 'done') {
          settled = true; // before the closing beat - a dismiss inside it must not reject
          barEl.style.width = '100%';
          setTimeout(() => {
            modal.close();
            resolve(t.result);
          }, 350);
          return;
        }
        if (t.state === 'failed') {
          settled = true;
          modal.close();
          const err = new Error(t.error || 'That task did not finish. Please try again.');
          if (t.requiresForce) err.requiresForce = true;
          if (t.requiresVersionConfirm) {
            err.requiresVersionConfirm = true;
            err.fromVersion = t.fromVersion;
            err.toVersion = t.toVersion;
          }
          reject(err);
          return;
        }
        setTimeout(poll, pollMs);
      };
      poll();
    })();
  });
}

function fmt(n) {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return String(n);
}
