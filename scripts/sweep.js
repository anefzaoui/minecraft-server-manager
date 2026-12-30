'use strict';

// GitHub sweep: everything on GitHub that waits on the maintainer, in one report.
// Read-only: it lists, it never posts. It uses the GitHub CLI's own sign-in.
//
//   node scripts/sweep.js                    this repo (from the git remote)
//   node scripts/sweep.js --repo owner/name  another one
//   node scripts/sweep.js --all              closed items from more than 90 days ago too
//   node scripts/sweep.js --out sweep.log    write the report to a file as well
//
// It lists the newest items directly instead of searching: GitHub's search and
// its `since` filter can both leave out new items for hours.

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const { promisify } = require('node:util');
const { waitingOn, unansweredThreads, mergeState } = require('./lib/sweep');

const run = promisify(execFile);
const RECENT_MS = 90 * 24 * 60 * 60 * 1000;

/** @param {string[]} args */
async function gh(args) {
  const { stdout } = await run('gh', args, { maxBuffer: 64 * 1024 * 1024, timeout: 60_000 });
  return stdout;
}
const ghJson = async (/** @type {string[]} */ args) => JSON.parse(await gh(args));

/** @param {string} name */
function argValue(name) {
  const at = process.argv.indexOf(name);
  return at === -1 ? null : process.argv[at + 1] || null;
}

const WHO = 'author{login __typename}';
const LIST = 'first:100,orderBy:{field:UPDATED_AT,direction:DESC}';
const ISSUES = `issues(${LIST}){nodes{number title state createdAt updatedAt ${WHO}
  comments(last:20){nodes{createdAt ${WHO}}}}}`;
const PULLS = `pullRequests(${LIST}){nodes{number title state isDraft mergeable createdAt updatedAt ${WHO}
  commits(last:1){nodes{commit{committedDate statusCheckRollup{state}}}}
  comments(last:20){nodes{createdAt ${WHO}}} reviews(last:10){nodes{submittedAt ${WHO}}}
  reviewThreads(last:20){nodes{isResolved comments(last:1){nodes{createdAt ${WHO}}}}}}}`;
const DISCUSSIONS = `discussions(${LIST}){nodes{number title closed createdAt updatedAt ${WHO}
  comments(last:30){nodes{createdAt ${WHO} replies(last:10){nodes{createdAt ${WHO}}}}}}}`;

/**
 * One part of the report. A part that can't be read says so instead of looking empty.
 * @param {string} title
 * @param {() => Promise<string[]>} read
 */
async function section(title, read) {
  let lines;
  try {
    lines = await read();
  } catch (err) {
    lines = [`COULD NOT BE READ: ${/** @type {Error} */ (err).message.split('\n').slice(0, 2).join(' ')}`];
  }
  return [`== ${title}`, ...(lines.length ? lines : ['(nothing)']).map((l) => `  ${l}`), ''];
}

const day = (/** @type {string} */ iso) => iso.slice(0, 10);
const short = (/** @type {string} */ text) => (text.length > 80 ? `${text.slice(0, 79)}…` : text);

async function main() {
  const repo =
    argValue('--repo') || (await gh(['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner'])).trim();
  const [owner, name] = repo.split('/');
  const me = (await gh(['api', 'user', '-q', '.login'])).trim();
  const all = process.argv.includes('--all');
  const inScope = (/** @type {any} */ item) =>
    all || item.state === 'OPEN' || item.closed === false || Date.now() - Date.parse(item.updatedAt) < RECENT_MS;
  const read = async (/** @type {string} */ part) => {
    const query = `query($o:String!,$n:String!){repository(owner:$o,name:$n){list:${part}}}`;
    const answer = await ghJson(['api', 'graphql', '-f', `query=${query}`, '-f', `o=${owner}`, '-f', `n=${name}`]);
    return answer.data.repository.list.nodes;
  };
  const waiting = (/** @type {any[]} */ items) =>
    items.filter(inScope).flatMap((item) => {
      const last = waitingOn(item, me);
      if (!last) return [];
      return [
        `#${item.number} ${item.state.toLowerCase()}, ${last.what} by ${last.who} ${day(last.at)}: ${short(item.title)}`,
      ];
    });
  const pulls = read(PULLS);

  const parts = await Promise.all([
    section('issues where somebody else spoke last', async () => waiting(await read(ISSUES))),
    section('pull requests where somebody else spoke or pushed last', async () => waiting(await pulls)),
    section('discussion threads without an answer from you', async () =>
      (await read(DISCUSSIONS))
        .filter(inScope)
        .flatMap((/** @type {any} */ d) =>
          unansweredThreads(d, me).map((t) => `D${d.number} ${t.what} by ${t.who} ${day(t.at)}: ${short(d.title)}`)
        )
    ),
    section('merge board: open pull requests, the ones to act on first', async () =>
      (await pulls)
        .filter((/** @type {any} */ p) => p.state === 'OPEN')
        .map((/** @type {any} */ p) => ({ p, state: mergeState(p, me) }))
        .sort((/** @type {any} */ a, /** @type {any} */ b) => a.state.rank - b.state.rank)
        .map(
          (/** @type {any} */ { p, state }) =>
            `${state.label.padEnd(12)} #${p.number} ${p.author?.login}: ${short(p.title)}`
        )
    ),
    section('CI runs that wait for your approval (read the change first)', async () =>
      (await ghJson(['api', `repos/${repo}/actions/runs?status=action_required&per_page=50`])).workflow_runs.map(
        (/** @type {any} */ r) => `${r.head_branch} ${r.head_sha.slice(0, 8)}: ${r.name}`
      )
    ),
    section("main's workflows whose latest run failed", async () => {
      const fields = 'workflowName,conclusion,createdAt,url';
      const runs = await ghJson(['run', 'list', '-R', repo, '--branch', 'main', '--limit', '60', '--json', fields]);
      const latest = new Map();
      for (const r of runs) {
        // A run that was cancelled or is still going says nothing about main.
        if (r.conclusion && r.conclusion !== 'cancelled' && !latest.has(r.workflowName)) latest.set(r.workflowName, r);
      }
      return [...latest.values()]
        .filter((r) => r.conclusion !== 'success' && r.conclusion !== 'skipped')
        .map((r) => `${r.workflowName}: ${r.conclusion} ${day(r.createdAt)} ${r.url}`);
    }),
    section('private security reports (never discussed in public)', async () =>
      (await ghJson(['api', `repos/${repo}/security-advisories?per_page=50`]))
        .filter((/** @type {any} */ a) => a.state === 'triage' || a.state === 'draft')
        .map((/** @type {any} */ a) => `${a.ghsa_id} ${a.state} ${day(a.created_at)}`)
    ),
    section('Dependabot security alerts', async () =>
      (await ghJson(['api', `repos/${repo}/dependabot/alerts?state=open&per_page=50`])).map(
        (/** @type {any} */ a) =>
          `#${a.number} ${a.security_advisory.severity}: ${a.dependency.package.name} in ${a.dependency.manifest_path}`
      )
    ),
  ]);

  const report = [`SWEEP ${repo} ${new Date().toISOString().slice(0, 16)}Z as ${me}`, '', ...parts.flat()].join('\n');
  console.log(report);
  const out = argValue('--out');
  if (out) fs.writeFileSync(out, report);
}

main().catch((err) => {
  console.error(`The sweep could not run: ${err.message}`);
  process.exitCode = 1;
});
