'use strict';

// The updates that are under way, one row per server and kind ('mods' | 'pack'),
// written before each step that would be hard to understand afterwards. A panel that
// was restarted in the middle finds the row at boot (resume.js). A mod update whose
// old files didn't come up either leaves its row at NEEDS_PERSON, which holds further
// automatic mod updates of that server until somebody has looked.

const db = require('../db');
const { lastEventId, lifecycleActionAfter } = require('../events');

const NEEDS_PERSON = 'needs-person';

/**
 * @typedef {object} RunningUpdate
 * @property {string} server_id
 * @property {'mods' | 'pack'} kind
 * @property {string} step
 * @property {string | null} backup_id
 * @property {number} event_id  the newest history line when the step was written
 * @property {any} data
 */

/**
 * @param {string} serverId
 * @param {'mods' | 'pack'} kind
 * @param {string} step
 * @param {{ backupId?: string | null, data?: object }} [about]
 */
function save(serverId, kind, step, { backupId = null, data = {} } = {}) {
  db.run(
    `INSERT INTO running_updates (server_id, kind, step, backup_id, event_id, data_json) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(server_id, kind) DO UPDATE SET step = excluded.step, backup_id = excluded.backup_id,
       event_id = excluded.event_id, data_json = excluded.data_json`,
    serverId,
    kind,
    step,
    backupId,
    lastEventId(),
    JSON.stringify(data)
  );
}

/** @returns {RunningUpdate | null} */
function get(serverId, kind) {
  const row = db.get('SELECT * FROM running_updates WHERE server_id = ? AND kind = ?', serverId, kind);
  return row ? { ...row, data: JSON.parse(row.data_json) } : null;
}

/** @returns {RunningUpdate[]} */
function interrupted() {
  return db
    .all('SELECT * FROM running_updates WHERE step != ?', NEEDS_PERSON)
    .map((row) => ({ ...row, data: JSON.parse(row.data_json) }));
}

function clear(serverId, kind) {
  db.run('DELETE FROM running_updates WHERE server_id = ? AND kind = ?', serverId, kind);
}

/** Whether automatic mod updates wait until a person has started, stopped or restarted this server. */
function waitsForPerson(serverId) {
  const run = get(serverId, 'mods');
  return Boolean(
    run && run.step === NEEDS_PERSON && !lifecycleActionAfter(serverId, run.event_id, { peopleOnly: true })
  );
}

module.exports = { NEEDS_PERSON, save, get, interrupted, clear, waitsForPerson };
