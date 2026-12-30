'use strict';

// Puts Mister Download Manager's programs, which large downloads go through (src/services/mdm.js),
// into a folder: vendor/mdm, or the one named as the first argument.
//
//   pnpm run mdm
//
// One version per release of the panel, tried with it. To move to a newer one: set VERSION, take
// the four checksums from that release's SHA256SUMS.txt after checking its signature
// (SHA256SUMS.txt.sig, key 5826D399249DE856EA087D802E293C28E8A69D74), and run the downloader's
// checks in the verify skill. Needs nothing but Node.js and the system's `tar`.

const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const VERSION = '0.6.1';
const FILES = {
  'linux-x64': ['linux-x86_64.tar.gz', 'b2b35b757d575698e91cba8f940cd8004ef84616f9d55d6b4896d8fc8c49d5e0'],
  'linux-arm64': ['linux-arm64.tar.gz', 'c2b5c433e9b6f2a04dfa8f0ded61c6a2ef6d783c720934f5a4863a24b3870352'],
  'win32-x64': ['x64.zip', 'c9e0355962ec1cce19c3f9cb16e202f67f5c6806c0ef8baa6ab377a2d7c677d1'],
  'win32-arm64': ['arm64.zip', '2736fb84f63ee03a9edc7bf329ccae329533ca4ddec08d79529ed31e36899d31'],
};
// What the panel uses of a release, and the licence that goes with it (GPL-3.0).
const KEEP = ['misterdownloadmanager', 'misterdownloadmanager-cli', 'LICENSE', 'ATTRIBUTION.md'];

/** The folder inside `dir` (or `dir` itself) that holds the programs. */
function programsIn(dir) {
  const has = (d) => fs.readdirSync(d).some((name) => /^misterdownloadmanager(\.exe)?$/.test(name));
  if (has(dir)) return dir;
  const inner = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(dir, entry.name));
  return inner.find(has) || null;
}

async function main() {
  const target = path.resolve(process.argv[2] || path.join(__dirname, '..', 'vendor', 'mdm'));
  const file = FILES[`${process.platform}-${process.arch}`];
  if (!file) {
    console.log('There is no package for this system, so the panel keeps downloading by itself. Nothing was changed.');
    return;
  }
  const [name, sha256] = file;
  const url = `https://github.com/anefzaoui/misterdownloadmanager/releases/download/v${VERSION}/MisterDownloadManager-${VERSION}-${name}`;
  console.log(`Fetching Mister Download Manager ${VERSION} (${name})…`);
  const res = await fetch(url, { signal: AbortSignal.timeout(10 * 60 * 1000) });
  if (!res.ok) throw new Error(`GitHub answered HTTP ${res.status}.`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const got = crypto.createHash('sha256').update(bytes).digest('hex');
  if (got !== sha256) throw new Error(`The file is not the one expected (sha256 ${got}). Nothing was changed.`);

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'msm-mdm-'));
  try {
    const archive = path.join(work, name);
    const unpacked = path.join(work, 'unpacked');
    fs.writeFileSync(archive, bytes);
    fs.mkdirSync(unpacked);
    // Windows' own tar reads zip files; another one earlier in PATH may not.
    const tar =
      process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
    const run = spawnSync(tar, ['-xf', archive, '-C', unpacked], { stdio: 'inherit' });
    if (run.status !== 0) throw new Error('The file could not be unpacked.');
    const from = programsIn(unpacked);
    if (!from) throw new Error('The programs are not in the file.');
    fs.mkdirSync(target, { recursive: true });
    for (const entry of fs.readdirSync(from)) {
      if (KEEP.includes(entry.replace(/\.exe$/, ''))) fs.copyFileSync(path.join(from, entry), path.join(target, entry));
    }
    console.log(`Done. Large downloads go through it from the panel's next start (${target}).`);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(`Mister Download Manager was not installed. ${err.message}`);
  process.exit(1);
});
