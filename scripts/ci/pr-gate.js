'use strict';

// Checks a pull request's description, forks included, and can ask an outside author for missing
// screenshots.
//
//   node scripts/ci/pr-gate.js               in CI: judges the pull request of GITHUB_EVENT_PATH
//   node scripts/ci/pr-gate.js --pr <N>      by hand: the same for any pull request
//   ... --apply                              also writes to GitHub (below); without it, it says what it would do
//
// It never checks out or runs anything of the pull request: the description and the file list come
// through GitHub's API, as data, and pr-body.js judges them. The copy that runs is the base branch's.
//
// With `--apply` and a token that can write (CI has neither today, see pr-description.yml): when an
// outside author's pull request changes what people see and shows no screenshots, it posts one comment
// (edited later, never repeated), adds the `needs-screenshots` label and makes it a draft. When the
// screenshots are there, the label comes off and the comment says so.

const fs = require('node:fs');
const prBody = require('./pr-body');

const LABEL = 'needs-screenshots';
const MARKER = '<!-- msm:pr-screenshots -->';
const COMMENTER = 'github-actions[bot]';
const TRUSTED = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const SHOWN_FILES = 15;

/** GitHub's API for one repository. Writes only with `apply`; otherwise it says what it would do. */
function github({ repo, token, apply, fetchImpl = fetch, log = console.log }) {
  async function request(method, path, data) {
    if (method !== 'GET' && !apply) {
      log(`dry run: would ${method} ${path}`);
      return null;
    }
    const res = await fetchImpl(`https://api.github.com/${path}`, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': 'msm-pr-gate',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    if (!res.ok) throw Object.assign(new Error(`${method} ${path} answered ${res.status}`), { status: res.status });
    return res.status === 204 ? null : res.json();
  }
  async function pages(path) {
    const all = [];
    for (let page = 1; page <= 30; page++) {
      const items = await request('GET', `${path}?per_page=100&page=${page}`);
      all.push(...items);
      if (items.length < 100) break;
    }
    return all;
  }
  return {
    apply,
    pull: (n) => request('GET', `repos/${repo}/pulls/${n}`),
    files: (n) => pages(`repos/${repo}/pulls/${n}/files`),
    comments: (n) => pages(`repos/${repo}/issues/${n}/comments`),
    comment: (n, body) => request('POST', `repos/${repo}/issues/${n}/comments`, { body }),
    editComment: (id, body) => request('PATCH', `repos/${repo}/issues/comments/${id}`, { body }),
    addLabel: (n) => request('POST', `repos/${repo}/issues/${n}/labels`, { labels: [LABEL] }),
    removeLabel: (n) => request('DELETE', `repos/${repo}/issues/${n}/labels/${LABEL}`),
    async draft(nodeId) {
      const query =
        'mutation($id: ID!) { convertPullRequestToDraft(input: {pullRequestId: $id}) { clientMutationId } }';
      const out = await request('POST', 'graphql', { query, variables: { id: nodeId } });
      if (out?.errors) throw new Error(`convertPullRequestToDraft: ${out.errors[0]?.message}`);
    },
  };
}

function isOutside(pr) {
  const login = String(pr.user?.login || '').toLowerCase();
  return !prBody.isBot(pr.user) && !prBody.MAINTAINERS.has(login) && !TRUSTED.has(pr.author_association);
}

function askForScreenshots(repo, seen) {
  const docs = `https://github.com/${repo}/blob/main/CONTRIBUTING.md#screenshots`;
  // A file name is the author's text: no backtick may end the code span it sits in.
  const listed = seen.slice(0, SHOWN_FILES).map(([file, kind]) => `- \`${file.replaceAll('`', '')}\` (${kind})`);
  if (seen.length > SHOWN_FILES) listed.push(`- and ${seen.length - SHOWN_FILES} more`);
  return [
    MARKER,
    'Thanks for the pull request! It changes what people see, and its description has no screenshots yet, so it is ' +
      'a draft until they are there.',
    '',
    'Changed on screen:',
    ...listed,
    '',
    'What to capture:',
    '- every page and state the change touches, **before** (main) **and after** (this branch);',
    '- **dark and light** theme, **desktop and phone width** (390 px);',
    '- for a new feature, every step from where it starts to its result;',
    '- test servers and made-up names only.',
    '',
    `Edit the description and drop the images into it ([how](${docs})). If nothing at all changes on screen, write ` +
      '`Screenshots: none (<why>)` instead. This check runs again on every edit; when it passes, the label comes off ' +
      'and you can mark the pull request ready for review.',
    '',
  ].join('\n');
}

const THANKS = [
  MARKER,
  'The screenshots are there now (or the description says why there is nothing to see), thank you! Mark the pull ' +
    'request ready for review when it is done.',
  '',
].join('\n');

/** Ask for, or stop asking for, screenshots. A write that fails is a warning, never the result. */
async function followUp(gh, pr, results, files, { repo, log = console.log }) {
  if (pr.state !== 'open' || !isOutside(pr)) return;
  const attempt = async (what, step) => {
    try {
      await step();
      if (gh.apply) log(`done: ${what}`);
    } catch (err) {
      log(`::warning title=Pull request description::Could not finish "${what}": ${err.message}`);
    }
  };
  const labelled = (pr.labels || []).some((label) => label.name === LABEL);
  const comments = await gh.comments(pr.number);
  const ours = comments.find((c) => c.user?.login === COMMENTER && String(c.body).startsWith(MARKER));
  const say = async (body) => {
    if (!ours) await attempt('comment', () => gh.comment(pr.number, body));
    else if (ours.body.trim() !== body.trim()) await attempt('comment updated', () => gh.editComment(ours.id, body));
  };

  if (results.some((r) => r.rule === 'pr-screenshots')) {
    await say(askForScreenshots(repo, prBody.visible(files)));
    if (!labelled) await attempt('label added', () => gh.addLabel(pr.number));
    if (!pr.draft) await attempt('draft', () => gh.draft(pr.node_id));
    return;
  }
  if (labelled) await attempt('label removed', () => gh.removeLabel(pr.number));
  if (ours) await say(THANKS);
}

/** Judge one pull request; returns the number of errors. */
async function run(gh, number, { repo, log = console.log }) {
  // Read it again rather than trust the event: a later edit may have come since.
  const pr = await gh.pull(number);
  const files = (await gh.files(number)).flatMap((f) =>
    f.status === 'renamed' && f.previous_filename ? [f.previous_filename, f.filename] : [f.filename]
  );
  const results = prBody.check({
    title: pr.title,
    body: pr.body,
    user: pr.user,
    fork: pr.head?.repo?.full_name !== repo,
    files,
  });
  const errors = prBody.report(results, files);
  await followUp(gh, pr, results, files, { repo, log });
  return errors;
}

async function main(argv) {
  const at = argv.indexOf('--pr');
  const event = at < 0 ? JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')) : null;
  const number = event ? event.pull_request.number : Number(argv[at + 1]);
  const repo = event ? event.repository.full_name : prBody.REPO;
  const gh = github({ repo, token: process.env.GH_TOKEN, apply: argv.includes('--apply') });
  if (await run(gh, number, { repo })) process.exitCode = 1;
}

module.exports = { LABEL, MARKER, github, run, isOutside, askForScreenshots };

if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
