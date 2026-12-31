'use strict';

// The CSS build after an install must also work when the folder has a space in its path.

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'postinstall.js');

function install(t, { withCli }) {
  const root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'msm-postinstall-')), 'Some Name & Co');
  t.after(() => fs.rmSync(path.dirname(root), { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  fs.copyFileSync(SCRIPT, path.join(root, 'scripts', 'postinstall.js'));
  if (withCli) {
    // A stand-in for the Tailwind CLI, with the shims a package manager makes for it.
    const cli = path.join(root, 'node_modules', '@tailwindcss', 'cli');
    const shims = path.join(root, 'node_modules', '.bin');
    fs.mkdirSync(cli, { recursive: true });
    fs.mkdirSync(shims, { recursive: true });
    fs.writeFileSync(path.join(cli, 'package.json'), JSON.stringify({ bin: { tailwindcss: './cli.js' } }));
    fs.writeFileSync(
      path.join(cli, 'cli.js'),
      "require('node:fs').writeFileSync('built.json', JSON.stringify(process.argv.slice(2)));"
    );
    fs.writeFileSync(path.join(shims, 'tailwindcss.CMD'), '@node "%~dp0\\..\\@tailwindcss\\cli\\cli.js" %*\r\n');
    fs.writeFileSync(
      path.join(shims, 'tailwindcss'),
      '#!/bin/sh\nexec node "$(dirname "$0")/../@tailwindcss/cli/cli.js" "$@"\n',
      {
        mode: 0o755,
      }
    );
  }
  const res = spawnSync(process.execPath, [path.join(root, 'scripts', 'postinstall.js')], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, MSM_SKIP_POSTINSTALL: '' },
  });
  return { root, res };
}

test('the CSS is built in a folder with a space in its path', (t) => {
  const { root, res } = install(t, { withCli: true });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stderr, '');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'built.json'), 'utf8')), [
    '-i',
    'assets/css/input.css',
    '-o',
    'public/css/app.css',
    '--minify',
  ]);
});

test('an install without the build tools says so and does not fail', (t) => {
  const { res } = install(t, { withCli: false });
  assert.equal(res.status, 0);
  assert.match(res.stderr, /Tailwind CLI not found/);
});
