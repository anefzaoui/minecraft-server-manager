// What the page makes of an answer of /api/settings/panel-update/status while the panel is
// replaced. The panel that answers can be the version before or after the one this page came
// from. Its own file, so the tests can run it.

/** Right before it stops, the old panel can answer once with something odd. */
const ODD_ANSWERS = 3;

/**
 * @param {any} answer the panel's; null while there is none; 'other' when something answers
 *   that doesn't know this address or this session (an older version, or a database from before)
 * @param {{ version: string, current: string, wasAway?: boolean, odd?: number }} seen version:
 *   the one it changes to; wasAway: there was no answer before this one; odd: how many times in
 *   a row it was 'other', this one included
 * @returns {{ say?: string, reload?: boolean, stopped?: boolean }} stopped: no update is going
 *   on, and none has ended
 */
export function readAnswer(answer, { version, current, wasAway = false, odd = 0 }) {
  if (answer === null) return { say: 'The panel is restarting…' };
  if (answer === 'other') return { reload: wasAway || odd >= ODD_ANSWERS };
  const { update, result, preparing } = answer;
  if (update && !update.ended) {
    if (answer.version === version) return { say: `Version ${version} has started. Checking that it works…` };
    return {
      say: update.phase === 'undoing' || wasAway ? 'Bringing the old version back…' : 'The panel is about to restart…',
    };
  }
  if (result) return { reload: true };
  if (preparing) return { say: `Preparing version ${version}…` };
  if (update) return {}; // about to be written down
  return answer.version === current ? { stopped: true } : { reload: true };
}
