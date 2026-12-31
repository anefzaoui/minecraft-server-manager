'use strict';

// Runs automatically after `pnpm install` so a fresh clone is styled without the
// user having to remember `pnpm run build`. The Tailwind CSS bundle
// (public/css/app.css) is a build artifact, not committed - missing it renders
// every page unstyled, which is a classic "works on my machine" trap.
//
// This degrades gracefully: if build tooling isn't present (e.g. a production
// `pnpm install --prod`), it warns and exits 0 rather than hard-failing the
// install. The documented `pnpm install` (with dev deps) always produces the CSS.

const { spawnSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');

// Some environments set this to skip lifecycle build steps.
if (process.env.MSM_SKIP_POSTINSTALL === '1') {
  process.exit(0);
}

// Run the Tailwind CLI's own script with this Node rather than through a package
// manager or the .bin shim: on Windows the shim needs a shell, and a shell splits
// the path at a space ("C:\Users\Some Name\...").
const root = path.join(__dirname, '..');
const cli = path.join(root, 'node_modules', '@tailwindcss', 'cli');
let bin = '';
try {
  bin = path.join(cli, JSON.parse(fs.readFileSync(path.join(cli, 'package.json'), 'utf8')).bin.tailwindcss);
} catch {
  // Not installed; said below.
}

if (!bin || !fs.existsSync(bin)) {
  console.warn(
    '[postinstall] Tailwind CLI not found (production/prod-only install?). ' +
      'Run `pnpm run build` before `pnpm start`, or the UI will render unstyled.'
  );
  process.exit(0);
}

const res = spawnSync(process.execPath, [bin, '-i', 'assets/css/input.css', '-o', 'public/css/app.css', '--minify'], {
  cwd: root,
  stdio: 'inherit',
});

if (res.status !== 0) {
  console.warn(
    '[postinstall] Could not build the CSS bundle automatically. ' +
      'Run `pnpm run build` before `pnpm start`, or the UI will render unstyled.'
  );
}

// Never fail the install over the CSS build.
process.exit(0);
