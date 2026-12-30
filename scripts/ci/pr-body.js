'use strict';

// A pull request's description and file list, checked against what review kept asking for.
//
//   pnpm run pr:check <description.md>            before you open the pull request
//   node scripts/ci/pr-gate.js --apply            in CI (.github/workflows/pr-description.yml)
//
//   pr-verified      a `Verified:` line (how it was run for real) and a `Not verified:` line.
//   pr-screenshots   a change to what people see embeds a picture, or says `Screenshots: none (<why>)`.
//   pr-feature-issue an outside author's new feature (a `feat` title) links the issue where its
//                    design was agreed.
//   pr-rulebook      a description that says an AI wrote it names the AI Rulebook row it followed.
//   pr-refs          a Claude Code description says `Refs #N`, never a closing word: the maintainer
//                    closes an issue after checking the fix with its reporter.
//   pr-private-path  no local path that names a person's account.
//
// From a branch of this repository all of them fail the check. From a fork only pr-screenshots and
// pr-feature-issue do; the rest are warnings. A bot's pull request is skipped. Everything here reads
// the description as text: nothing in it is run. Node built-ins only, so CI needs no install.

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');

const REPO = 'anefzaoui/minecraft-server-manager';
const MAINTAINERS = new Set(['anefzaoui']);

// What people see, judged from the changed files alone. A change here with truly nothing on screen
// says why: `Screenshots: none (<why>)`.
const VISIBLE = [
  [/^views\/.+\.hbs$/, 'a page of the panel'],
  [/^public\/js\/.+\.js$/, 'what a page does in the browser'],
  [/^assets\/css\/.+\.css$/, "the panel's styles"],
  [/^public\/(?:icons|fonts|img|images)\//, "the panel's pictures or fonts"],
  [/^src\/config\/field-catalog\/.+\.js$/, 'the labels and help of the server settings'],
  [/^website\/src\/(?:components|layouts|pages|styles|assets)\//, 'a page of the website'],
];

const PICTURE_HOSTS = [
  `https://raw\\.githubusercontent\\.com/${REPO}/pr-shots/`,
  'https://github\\.com/user-attachments/',
  'https://user-images\\.githubusercontent\\.com/',
].join('|');
const PICTURE = new RegExp(
  `!\\[[^\\]]*\\]\\(\\s*<?(?:${PICTURE_HOSTS})|<img\\b[^>]*?\\bsrc\\s*=\\s*["']?(?:${PICTURE_HOSTS})`,
  'i'
);
const NO_SCREENSHOTS = /^\W*Screenshots:\s*none\s*\(\s*([^)\s][^)]*)\)/im;
const ISSUE = new RegExp(`https://github\\.com/${REPO}/issues/\\d+|(?<![\\w/])#\\d+\\b`, 'i');
const CLOSING =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b:?[ \t]+(?:[\w.-]+\/[\w.-]+#\d+|#\d+|https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+)/gi;
const CLAUDE_FOOTER = /Generated with \[Claude Code\]/;
const ACCOUNT_PATH = /[A-Za-z]:[\\/]Users[\\/]([^\\/\s<>%`"']+)|(?<![\w.])\/(?:home|Users)\/([^/\s<>$`"']+)/g;
const MADE_UP_ACCOUNTS = new Set(['user', 'username', 'name', 'you', 'me', 'example', 'runner', 'node', 'public']);

/** The description without the template's comments, which are instructions, not answers. */
function withoutComments(body) {
  return String(body || '')
    .replace(/\r\n/g, '\n')
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '');
}

/** Whether `label:` is followed by an answer, on its line or as a list right below it. */
function answered(body, label) {
  const lines = body.split('\n');
  const start = new RegExp(`^\\W*${label}:\\**[ \\t]*(.*)$`, 'i');
  for (let i = 0; i < lines.length; i++) {
    const found = lines[i].match(start);
    if (!found) continue;
    if (/\w/.test(found[1])) return true;
    const next = lines.slice(i + 1).find((line) => line.trim());
    return Boolean(next) && /\w/.test(next) && !/^\s*#|^\W*(?:Not verified|Verified|Rulebook|Screenshots):/i.test(next);
  }
  return false;
}

/** The changed files that change what people see, as [file, what it is]. */
function visible(files) {
  return files.flatMap((file) => {
    const kind = VISIBLE.find(([pattern]) => pattern.test(file));
    return kind ? [[file, kind[1]]] : [];
  });
}

function hasScreenshots(body) {
  if (PICTURE.test(body)) return true;
  const none = body.match(NO_SCREENSHOTS);
  // A one-word reason ("n/a", "small") doesn't excuse a missing picture.
  return Boolean(none) && none[1].trim().split(/\s+/).length >= 2;
}

/** What a user type or login says about who opened it. */
function isBot(user) {
  return user?.type === 'Bot' || /\[bot\]$/.test(user?.login || '');
}

/**
 * Check a pull request.
 * @param {{ title?: string, body?: string|null, user?: { login?: string, type?: string },
 *   fork?: boolean, files: string[] }} pr
 * @returns {{ rule: string, level: 'error'|'warning', message: string }[]}
 */
function check({ title = '', body = '', user = {}, fork = true, files }) {
  if (isBot(user)) return [];
  const text = withoutComments(body);
  const strict = fork ? 'warning' : 'error';
  const out = [];
  const add = (rule, level, message) => out.push({ rule, level, message });

  const missing = ['Verified', 'Not verified'].filter((label) => !answered(text, label));
  if (missing.length) {
    add(
      'pr-verified',
      strict,
      `The description has no answer after ${missing.map((m) => `"${m}:"`).join(' and ')}. A change is merged on ` +
        'evidence. Say how you ran it for real and what you could not check ("nothing left" is a fine answer).'
    );
  }

  const seen = visible(files);
  if (seen.length && !hasScreenshots(text)) {
    const names = seen.slice(0, 3).map(([file]) => file);
    const more = seen.length > 3 ? ` and ${seen.length - 3} more` : '';
    add(
      'pr-screenshots',
      'error',
      `The change shows people something new (${names.join(', ')}${more}) and the description has no screenshot. ` +
        'Show each changed page and state, before and after, dark and light, desktop and phone width: drop the ' +
        'images into the description on GitHub (CONTRIBUTING.md#screenshots). A change with nothing on screen says ' +
        'so in a line "Screenshots: none (<why>)".'
    );
  }

  if (/^feat\b/i.test(title) && !MAINTAINERS.has(String(user.login).toLowerCase()) && !ISSUE.test(text)) {
    add(
      'pr-feature-issue',
      'error',
      'A new feature links no issue. Its design is agreed in an issue first: open one, or use the one it was agreed ' +
        'in, and add "Refs #N" to the description.'
    );
  }

  const saysAi = CLAUDE_FOOTER.test(text) || /^\W*(?:\[x\]\s*)?AI[- ]assisted\b(?!\?)/im.test(text);
  if (saysAi && !answered(text, 'Rulebook')) {
    add(
      'pr-rulebook',
      'warning',
      'An AI helped, and the description does not name the AI Rulebook row it followed. Add a line such as ' +
        '"Rulebook: bug-fixer" (AGENTS.md).'
    );
  }

  const closing = CLAUDE_FOOTER.test(text) ? text.match(CLOSING) : null;
  if (closing) {
    add(
      'pr-refs',
      strict,
      `The description uses a word that closes an issue at the merge (${[...new Set(closing)].join(', ')}). Write ` +
        '"Refs #N": the maintainer closes it after checking the fix with its reporter.'
    );
  }

  const accounts = [...text.matchAll(ACCOUNT_PATH)].map((m) => m[1] || m[2]);
  if (accounts.some((name) => !MADE_UP_ACCOUNTS.has(name.toLowerCase()))) {
    add(
      'pr-private-path',
      strict,
      "The description holds a path with a person's account name, and a pull request is public. Write it for anyone, " +
        'for example <data folder>/servers.'
    );
  }
  return out;
}

/** Print the results, as annotations too in GitHub Actions. Returns the number of errors. */
function report(results, files) {
  for (const { rule, level, message } of results) {
    console.log(`${level}: [${rule}] ${message}`);
    if (process.env.GITHUB_ACTIONS === 'true') {
      // A file name is the author's text: nothing in it may start a workflow command of its own.
      const safe = message.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
      console.log(`::${level} title=Pull request description, ${rule}::${safe}`);
    }
  }
  const errors = results.filter((r) => r.level === 'error').length;
  console.log(`${files.length} changed files, ${visible(files).length} on screen, ${errors} errors.`);
  return errors;
}

function main(argv) {
  const at = argv.indexOf('--body-file');
  const file = at >= 0 ? argv[at + 1] : undefined;
  if (!file) {
    console.error('Usage: pnpm run pr:check <description.md> [--title "feat: ..."] [--maintainer]');
    process.exitCode = 2;
    return;
  }
  const titleAt = argv.indexOf('--title');
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  const maintainer = argv.includes('--maintainer');
  const files = git('-c', 'core.quotepath=off', 'diff', '--name-only', '--no-renames', 'origin/main...HEAD')
    .split('\n')
    .filter(Boolean);
  const results = check({
    title: titleAt >= 0 ? argv[titleAt + 1] : git('log', '-1', '--format=%s'),
    body: fs.readFileSync(file, 'utf8'),
    user: { login: maintainer ? 'anefzaoui' : 'someone' },
    fork: !maintainer,
    files,
  });
  if (report(results, files)) process.exitCode = 1;
}

module.exports = { REPO, MAINTAINERS, check, report, visible, isBot };

if (require.main === module) main(process.argv.slice(2));
