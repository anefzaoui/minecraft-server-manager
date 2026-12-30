'use strict';

// CI publishes `:v<version>` once, for the release, and never moves it afterwards.
// scripts/image-version-tag.js decides that before every publish; `docker buildx imagetools
// inspect` is stood in for here, with the answers GHCR and buildx really gave.

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const yaml = require('js-yaml');
const { decide, main } = require('../scripts/image-version-tag');

const REF = 'ghcr.io/example/panel:v1.2.3';
const THIS_RUN = 'b'.repeat(40);
const RELEASE = 'a'.repeat(40);
const MISSING = { status: 1, stdout: '', stderr: `ERROR: ${REF}: not found\n` };

/** What `inspect --format '{{json .Image}}'` prints for a two-platform image. */
function published(...revisions) {
  const image = {};
  revisions.forEach((revision, i) => {
    const Labels = revision ? { 'org.opencontainers.image.revision': revision } : undefined;
    image[`linux/arch${i}`] = { os: 'linux', config: { Labels } };
  });
  return { status: 0, stdout: JSON.stringify(image), stderr: '' };
}

test('the first publish after a version bump writes the tag, for this commit', () => {
  assert.deepEqual(decide(REF, MISSING, THIS_RUN), { write: true, commit: THIS_RUN });
});

test('a tag that exists is never written again, and names the commit it was built from', () => {
  // A later push without a bump, a rerun, and a manual run on main all land here.
  assert.deepEqual(decide(REF, published(RELEASE, RELEASE), THIS_RUN), { write: false, commit: RELEASE });
  // A rerun of the very run that published it.
  assert.deepEqual(decide(REF, published(THIS_RUN, THIS_RUN), THIS_RUN), { write: false, commit: THIS_RUN });
});

test('an image without one clear commit is still never overwritten', () => {
  // v0.15.0 and older carry no commit label.
  for (const answer of [published(null, null), published(RELEASE, THIS_RUN), published(RELEASE, null), published()]) {
    assert.deepEqual(decide(REF, answer, THIS_RUN), { write: false, commit: '' }, answer.stdout);
  }
  for (const stdout of ['', 'not json', 'null', '{"linux/amd64":null}']) {
    assert.deepEqual(decide(REF, { status: 0, stdout, stderr: '' }, THIS_RUN), { write: false, commit: '' }, stdout);
  }
  const hostile = published('main\nwrite=true', 'main\nwrite=true');
  assert.deepEqual(decide(REF, hostile, THIS_RUN), { write: false, commit: '' }, 'only a commit id is passed on');
});

test('any other failure stops the publish instead of reading as "missing"', () => {
  const answers = [
    'ERROR: failed to do request: Head "https://ghcr.io/v2/example/panel/manifests/v1.2.3": dial tcp: lookup ghcr.io: no such host',
    'ERROR: failed to do request: Head "https://ghcr.io/v2/example/panel/manifests/v1.2.3": dial tcp 127.0.0.1:443: connect: connection refused',
    'ERROR: failed to authorize: failed to fetch anonymous token: unexpected status from GET request to https://ghcr.io/token: 403 Forbidden',
    'ERROR: unexpected status from HEAD request to https://ghcr.io/v2/example/panel/manifests/v1.2.3: 503 Service Unavailable',
    'ERROR: unexpected status from HEAD request to https://ghcr.io/v2/example/panel/manifests/v1.2.3: 429 Too Many Requests',
    'ERROR: error getting credentials - err: exec: "docker-credential-x": executable file not found in $PATH, out: ``',
    'ERROR: ghcr.io/example/panel:v1.2.30: not found',
    "docker: 'buildx' is not a docker command.",
    '',
  ];
  for (const stderr of answers) {
    assert.throws(
      () => decide(REF, { status: 1, stdout: '', stderr }, THIS_RUN),
      /Could not tell whether ghcr\.io\/example\/panel:v1\.2\.3 exists.*nothing was tagged/s,
      stderr
    );
  }
  assert.throws(() => decide(REF, { status: null, stdout: '', stderr: '', error: new Error('spawn docker ENOENT') }), {
    message: /spawn docker ENOENT/,
  });
});

test('one version over its life: written once, whatever runs afterwards', () => {
  let tag = null;
  const run = (commit, { registry = 'up' } = {}) => {
    const lines = [];
    const inspect = () => {
      if (registry === 'down') return { status: 1, stdout: '', stderr: 'ERROR: dial tcp: i/o timeout' };
      return tag ? published(tag, tag) : MISSING;
    };
    const code = main([REF], { env: { GITHUB_SHA: commit }, inspect, out: (s) => lines.push(s), log: () => {} });
    const out = Object.fromEntries(
      lines
        .join('')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => l.split('='))
    );
    if (code === 0 && out.write === 'true') tag = commit;
    return { code, ...out };
  };
  const [bump, later, manual] = ['1', '2', '3'].map((c) => c.repeat(40));
  assert.deepEqual(run(bump, { registry: 'down' }), { code: 1 }, 'a failed check prints no decision');
  assert.equal(tag, null);
  assert.deepEqual(run(bump), { code: 0, write: 'true', commit: bump }, 'the rerun publishes it');
  assert.deepEqual(run(bump), { code: 0, write: 'false', commit: bump }, 'another rerun leaves it');
  assert.deepEqual(run(later), { code: 0, write: 'false', commit: bump }, 'a push without a bump leaves it');
  assert.deepEqual(run(manual, { registry: 'down' }), { code: 1 });
  assert.deepEqual(run(manual), { code: 0, write: 'false', commit: bump }, 'a manual run leaves it');
  assert.equal(tag, bump);
});

test('missing input is refused', () => {
  const quiet = { inspect: () => MISSING, out: () => assert.fail('printed a decision'), log: () => {} };
  assert.equal(main([], { ...quiet, env: { GITHUB_SHA: THIS_RUN } }), 1);
  assert.equal(main(['ghcr.io/example/panel:v'], { ...quiet, env: { GITHUB_SHA: THIS_RUN } }), 1, 'an empty version');
  assert.equal(main([REF], { ...quiet, env: {} }), 1, 'no commit');
});

test('run as CI runs it, with a stand-in docker on PATH', { skip: process.platform === 'win32' }, () => {
  const bin = fs.mkdtempSync(path.join(process.env.DATA_DIR, 'bin-'));
  const cli = (body) => {
    fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh\necho "$@" >'${bin}/args'\n${body}\n`, { mode: 0o755 });
    return spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'image-version-tag.js'), REF], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_SHA: THIS_RUN },
    });
  };
  const first = cli(`echo 'ERROR: ${REF}: not found' >&2; exit 1`);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout, `write=true\ncommit=${THIS_RUN}\n`);
  assert.equal(
    fs.readFileSync(path.join(bin, 'args'), 'utf8').trim(),
    `buildx imagetools inspect ${REF} --format {{json .Image}}`
  );
  const down = cli(`echo 'ERROR: dial tcp: i/o timeout' >&2; exit 1`);
  assert.equal(down.status, 1);
  assert.equal(down.stdout, '', 'no decision for GITHUB_OUTPUT');
  assert.match(down.stderr, /i\/o timeout/);
});

test('the workflow writes the version tag only behind that decision', () => {
  const ci = yaml.load(fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'ci.yml'), 'utf8'));
  const steps = Object.values(ci.jobs).flatMap((job) => job.steps || []);
  const creates = steps.filter((s) => /imagetools create/.test(s.run || ''));
  const versioned = creates.filter((s) => /:v\$\{/.test(s.run));
  assert.equal(versioned.length, 1, 'one step writes :v<version>');
  assert.equal(versioned[0].if, "steps.version_tag.outputs.write == 'true'");
  assert.doesNotMatch(versioned[0].run, /:latest"/);
  const latest = creates.filter((s) => /:latest"/.test(s.run));
  assert.equal(latest.length, 1, ':latest still follows main');
  assert.equal(latest[0].if, undefined);
  for (const s of steps) assert.doesNotMatch(String(s.with?.tags || ''), /:v/, 'no other step tags a version');

  const decision = ci.jobs.merge.steps.find((s) => s.id === 'version_tag');
  assert.match(decision.run, /node scripts\/image-version-tag\.js/);
  assert.equal(decision['continue-on-error'], undefined);

  // A release step that failed once runs again on a later push, whose commit is not the image's.
  const build = ci.jobs.docker.steps.find((s) => s.id === 'build');
  assert.match(build.with.labels, /org\.opencontainers\.image\.revision=\$\{\{ github\.sha \}\}/);
  assert.equal(ci.jobs.merge.outputs.version_commit, '${{ steps.version_tag.outputs.commit }}');
  const release = ci.jobs.release.steps.find((s) => /gh release create/.test(s.run || ''));
  assert.equal(release.env.COMMIT, '${{ needs.merge.outputs.version_commit }}');
  assert.match(release.run, /--target "\$COMMIT"/);
});
