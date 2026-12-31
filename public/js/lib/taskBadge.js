// The number on the task list in the top bar: what runs, and what failed since
// the list was last opened. What finished stays in the list without a number.

/**
 * @param {{ id: string, state: string }[]} tasks
 * @param {Set<string>} seen ids of failed tasks somebody has looked at
 */
export function taskBadge(tasks, seen) {
  const running = tasks.filter((t) => t.state === 'running').length;
  const failed = tasks.filter((t) => t.state === 'failed' && !seen.has(t.id)).length;
  const words = [running && `${running} running`, failed && `${failed} failed`].filter(Boolean).join(', ');
  return { running, failed, count: running + failed, label: words ? `Background tasks: ${words}` : 'Background tasks' };
}
