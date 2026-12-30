'use strict';

// Decide whether this CI run may write the image tag `:v<version>`. A version's tag is written
// once, by the first publish after the version changed, and never moves: whoever pins it gets that
// release. Prints two lines for $GITHUB_OUTPUT:
//
//   write=true|false   true only when the registry says the tag doesn't exist
//   commit=<sha>       the commit the version's image was built from (empty: it doesn't say)
//
// "The tag doesn't exist" is one exact answer. Anything else that isn't an image (the registry is
// down, refuses the login, limits the rate) fails the run: guessing "missing" there would overwrite
// a released image. Rerun the job once the registry answers.
//
// Usage: GITHUB_SHA=<sha> node scripts/image-version-tag.js ghcr.io/<owner>/<name>:v<version>

const { spawnSync } = require('node:child_process');

const REVISION = 'org.opencontainers.image.revision';

/** @param {string} ref */
function inspectImage(ref) {
  return spawnSync('docker', ['buildx', 'imagetools', 'inspect', ref, '--format', '{{json .Image}}'], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
}

/**
 * The one commit every platform of the image was built from, or '' when it doesn't say or they
 * disagree. Images up to v0.15.0 carry no label.
 * @param {string} json
 */
function builtFrom(json) {
  let image;
  try {
    image = JSON.parse(json);
  } catch {
    return '';
  }
  const commits = new Set(Object.values(image || {}).map((platform) => platform?.config?.Labels?.[REVISION]));
  const [commit] = commits;
  return commits.size === 1 && /^[0-9a-f]{40}$/.test(commit || '') ? commit : '';
}

/**
 * @param {string} ref
 * @param {{ status: number | null, stdout: string, stderr: string, error?: Error }} answer
 * @param {string} sha this run's commit
 */
function decide(ref, answer, sha) {
  if (answer.status === 0) return { write: false, commit: builtFrom(answer.stdout) };
  const said = (answer.error ? answer.error.message : answer.stderr || '').trim();
  if (!answer.error && said.split(/\r?\n/).includes(`ERROR: ${ref}: not found`)) return { write: true, commit: sha };
  throw new Error(
    `Could not tell whether ${ref} exists, so nothing was tagged with it. Rerun this job when the registry answers. It said: ${said || '(nothing)'}`
  );
}

/** @param {string[]} argv */
function main(
  argv,
  {
    env = process.env,
    inspect = inspectImage,
    out = (/** @type {string} */ s) => process.stdout.write(s),
    log = (/** @type {string} */ s) => process.stderr.write(s),
  } = {}
) {
  const ref = argv[0] || '';
  const sha = env.GITHUB_SHA || '';
  if (!/:v\d[\w.-]*$/.test(ref) || !sha) {
    log('Usage: GITHUB_SHA=<sha> node scripts/image-version-tag.js <image>:v<version>\n');
    return 1;
  }
  try {
    const { write, commit } = decide(ref, inspect(ref), sha);
    log(
      write
        ? `${ref} does not exist yet: this run publishes it.\n`
        : `${ref} is already published (built from ${commit || 'an unrecorded commit'}): it stays as it is.\n`
    );
    out(`write=${write}\ncommit=${commit}\n`);
    return 0;
  } catch (err) {
    log(`::error::${err.message}\n`);
    return 1;
  }
}

module.exports = { decide, main };

if (require.main === module) process.exitCode = main(process.argv.slice(2));
