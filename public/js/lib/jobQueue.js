// Work that is done one piece after the other, whenever it is added: what comes
// in while something runs waits for its turn, and `onDone` is called once, when
// nothing is left. No DOM, so test/job-queue.test.js runs it as it is.

/**
 * @template T
 * @param {{
 *   run: (item: T, place: { at: number, total: number }) => Promise<unknown>,
 *   onDone: (result: { done: T[], failed: { item: T, error: any }[] }) => void,
 * }} options
 * @returns {(items: T[]) => void} adds items; a round starts by itself
 */
export function jobQueue({ run, onDone }) {
  let waiting = [];
  let total = 0;
  let running = false;

  async function work() {
    running = true;
    const done = [];
    const failed = [];
    while (waiting.length) {
      const item = waiting.shift();
      try {
        await run(item, { at: total - waiting.length, total });
        done.push(item);
      } catch (error) {
        failed.push({ item, error });
      }
    }
    running = false;
    total = 0;
    onDone({ done, failed });
  }

  return (items) => {
    waiting = waiting.concat(items);
    total += items.length;
    if (!running && waiting.length) work();
  };
}
