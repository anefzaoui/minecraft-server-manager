// One observer for "do this to every element like that, now and later". Dialogs
// and rows drawn by page scripts get the same behaviour as server-rendered ones.

const jobs = []; // { selector, run }

function runJob({ selector, run }, root) {
  if (root.matches?.(selector)) run(root);
  for (const el of root.querySelectorAll(selector)) run(el);
}

/** Call `run` for every match in the page and for each one that is added. */
export function onAdded(selector, run) {
  const job = { selector, run };
  jobs.push(job);
  runJob(job, document);
}

new MutationObserver((records) => {
  for (const record of records) {
    for (const node of record.addedNodes) {
      if (node.nodeType !== 1 || !node.isConnected) continue;
      for (const job of jobs) runJob(job, node);
    }
  }
}).observe(document.documentElement, { childList: true, subtree: true });
