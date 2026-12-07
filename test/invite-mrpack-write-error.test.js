'use strict';

// generateMrpack must reject (not crash the process or hang) when the output
// file cannot be written. Forcing EISDIR: a directory already sits at the path
// the pack would be written to.

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { migrate } = require('../src/db/migrate');
migrate();
const db = require('../src/db');
const { dataPath } = require('../src/storage/pathGuard');
const { generateMrpack } = require('../src/integrations/invites');

test('generateMrpack rejects when the pack file cannot be written', async (t) => {
  db.run(
    `INSERT INTO servers (id, display_name, type, port_game, port_rcon, rcon_password_cipher, heap_mb, container_memory_mb, status, update_policy, env_json, mc_version)
     VALUES ('srv-mrpack', 'Mrpack', 'VANILLA', 25800, 25801, 'x', 1024, 1536, 'stopped', 'manual', '{}', '1.20.1')`
  );
  t.mock.method(Date, 'now', () => 1700000000000);
  fs.mkdirSync(dataPath('tmp', 'invite-srv-mrpack-1700000000000.mrpack'), { recursive: true });

  await assert.rejects(generateMrpack('srv-mrpack', { host: 'localhost:25800' }), { code: 'EISDIR' });
});
