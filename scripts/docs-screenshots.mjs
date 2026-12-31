// Takes every picture of the documentation again: docs/images, docs/images/mobile
// and docs/screenshots. How to run it is in docs/website.md ("Pictures").
//
// It starts the real panel with a throwaway data folder full of made-up servers
// and players (docs-screenshots/seed.js), next to a stand-in for Docker
// (docs-screenshots/docker.js), opens each page in a browser and takes the
// picture. No Docker, no Minecraft server and no account is needed. The list of
// pictures is docs-screenshots/pictures.mjs.

/* global Buffer, console, document, Image, fetch, getComputedStyle, NodeFilter, process, setTimeout */

import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { PICTURES } from './docs-screenshots/pictures.mjs';

const require = createRequire(import.meta.url);
const { startDocker } = require('./docs-screenshots/docker.js');
const { loadSharp, savePicture } = require('./docs-screenshots/save.js');
const { SHOWN_DATA_DIR } = require('./docs-screenshots/sample.js');

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(here);

const { values: opts } = parseArgs({
  options: {
    out: { type: 'string', default: path.join(root, 'docs') },
    only: { type: 'string', multiple: true },
    all: { type: 'boolean', default: false },
    port: { type: 'string', default: '35648' },
    browser: { type: 'string' },
    keep: { type: 'boolean', default: false },
    list: { type: 'boolean', default: false },
    help: { type: 'boolean', default: false },
  },
});

const HELP = `Takes the pictures of the documentation again.

  npx -y -p playwright node scripts/docs-screenshots.mjs [options]

  --out <folder>      where they go (default: docs, over the current ones)
  --only <text>       only pictures whose name contains this; can be given more than once
  --all               also replace pictures that look the same as the file there
  --port <number>     the panel's port (default 35648; the next one is used too)
  --browser <name>    msedge, chrome, chromium, or the path of a browser
  --keep              keep the panel running at the end, to look around (Ctrl+C ends it)
  --list              say which pictures there are and stop
`;

const wanted = PICTURES.filter((p) => !opts.only || opts.only.some((text) => p.files.some((f) => f.includes(text))));

if (opts.help) {
  console.log(HELP);
  process.exit(0);
}
if (opts.list) {
  for (const p of wanted) console.log(p.files.join('  =  '));
  process.exit(0);
}
if (!wanted.length) {
  console.error('No picture has that name. --list says which there are.');
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Playwright is no dependency of the panel: npx puts it next to its own bin
// folder, which is on the PATH while this runs.

async function loadPlaywright() {
  const places = String(process.env.PATH)
    .split(path.delimiter)
    .filter((dir) => dir.endsWith(path.join('node_modules', '.bin')))
    .map((dir) => path.dirname(dir));
  for (const dir of [...places, path.join(process.cwd(), 'node_modules')]) {
    for (const name of ['playwright', 'playwright-core']) {
      try {
        const entry = createRequire(path.join(dir, 'x.js')).resolve(name);
        const loaded = await import(pathToFileURL(entry).href);
        return loaded.chromium || loaded.default.chromium;
      } catch {
        // not here
      }
    }
  }
  throw new Error(`Playwright was not found. Start this script like so:\n\n${HELP}`);
}

async function openBrowser(chromium) {
  const pick = opts.browser;
  const tries = !pick
    ? [{ channel: 'chrome' }, { channel: 'msedge' }, {}]
    : pick === 'chromium'
      ? [{}]
      : /[\\/]/.test(pick)
        ? [{ executablePath: pick }]
        : [{ channel: pick }];
  let last;
  for (const how of tries) {
    try {
      return await chromium.launch(how);
    } catch (err) {
      last = err;
    }
  }
  throw new Error(
    `No browser could be started. Install Chrome or Edge, or run: npx playwright install chromium\n${last}`
  );
}

// ---------------------------------------------------------------------------
// The panel

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'msm-docs-pictures-'));
const password = crypto.randomBytes(12).toString('base64url');
const children = new Set();
let docker;

function run(script, env, { cwd }) {
  const child = spawn(process.execPath, [path.join(here, 'docs-screenshots', script)], {
    cwd, // not the repo, so nobody's .env is read
    env: { ...cleanEnv(), LOG_LEVEL: 'error', ...env },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'], // the last one lets it end by itself when this script is gone
  });
  children.add(child);
  child.on('exit', () => children.delete(child));
  let said = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', (text) => {
      said = (said + text).slice(-8000);
    });
  }
  return { child, said: () => said };
}

/** Only what a program needs to start: no setting or key of this computer reaches the sample panel. */
function cleanEnv() {
  const keep = /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|HOME|USERPROFILE|APPDATA|LOCALAPPDATA)$/i;
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => keep.test(key)));
}

function runInRepo(script, args) {
  const done = spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf8' });
  if (done.status !== 0) throw new Error(`${path.basename(script)} failed.\n${done.stdout}${done.stderr}`);
}

async function seed(dataDir, sizes) {
  const { child, said } = run(
    'seed.js',
    { DATA_DIR: dataDir, DOCS_SIZES: sizes, DOCS_PASSWORD: password },
    { cwd: work }
  );
  const code = await new Promise((resolve) => child.on('exit', resolve));
  if (code !== 0) throw new Error(`The sample data could not be made.\n${said()}`);
}

async function startPanel(dataDir, sizes, port) {
  const { child, said } = run(
    'panel.js',
    {
      DATA_DIR: dataDir,
      DOCS_SIZES: sizes,
      DOCKER_HOST: docker.url,
      NODE_ENV: 'production',
      PANEL_HOST: '127.0.0.1',
      PANEL_PORT: String(port),
      COOKIE_SECURE: 'auto',
      TRUST_PROXY: '1',
      SESSION_SECRET: crypto.randomBytes(32).toString('hex'),
    },
    { cwd: work }
  );
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 240; i++) {
    if (child.exitCode !== null) throw new Error(`The panel ended before it answered.\n${said()}`);
    const up = await fetch(`${base}/login`, { redirect: 'manual' }).catch(() => null);
    if (up) return base;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`The panel did not answer on port ${port}.\n${said()}`);
}

async function cleanUp() {
  for (const child of children) child.kill();
  await Promise.all([...children].map((child) => new Promise((resolve) => child.on('exit', resolve))));
  if (docker) await docker.close();
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

// ---------------------------------------------------------------------------
// Pages

const SCREENS = {
  desktop: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 },
  phone: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
};

/** What must never be in a picture: this computer's name, its addresses and the folders of the person using it. */
const PRIVATE = [
  os.hostname(),
  os.homedir(),
  ...Object.values(os.networkInterfaces())
    .flat()
    .filter((nic) => nic && !nic.internal)
    .map((nic) => nic.address),
].filter((text) => text && text.length > 3);

/**
 * Shows the data folder and the port of an ordinary panel in Docker and leaves out the panel's version, so a
 * release makes no picture wrong. Then checks that nothing private is left.
 */
async function checkPage(page) {
  const found = await page.evaluate(
    ({ swaps, secrets, version }) => {
      for (const el of document.querySelectorAll('span')) if (el.textContent.trim() === version) el.remove();
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      const fix = (text) => swaps.reduce((t, [from, to]) => t.replaceAll(from, to), text);
      while (walker.nextNode()) {
        const node = walker.currentNode;
        if (fix(node.data) !== node.data) node.data = fix(node.data);
      }
      const inputs = [...document.querySelectorAll('input, textarea')];
      for (const el of inputs) if (el.type !== 'password' && fix(el.value) !== el.value) el.value = fix(el.value);
      const all = [document.body.innerText, ...inputs.map((el) => el.value)].join('\n').toLowerCase();
      return secrets.filter((text) => all.includes(text.toLowerCase()));
    },
    {
      swaps: [
        ...['data', 'empty']
          .flatMap((d) => [path.join(work, d), path.join(work, d).replaceAll('\\', '/')])
          .map((folder) => [folder, SHOWN_DATA_DIR]),
        [opts.port, '25564'],
      ],
      secrets: PRIVATE,
      version: `v${require('../package.json').version}`,
    }
  );
  if (found.length) throw new Error(`Something about this computer is on the page: ${found.join(', ')}`);
}

/** Fonts, pictures and what the page still fetches. */
async function settle(page) {
  // The panel keeps a strip free for the scrollbar, which no picture has.
  await page.evaluate(() => (document.documentElement.style.scrollbarGutter = 'auto'));
  await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
  await page.evaluate(async () => {
    await document.fonts.ready;
    const wait = (img) =>
      new Promise((resolve) => {
        if (img.complete) return resolve();
        img.addEventListener('load', resolve, { once: true });
        img.addEventListener('error', resolve, { once: true });
        setTimeout(resolve, 4000);
      });
    const shown = [...document.images].filter((img) => img.checkVisibility());
    for (const img of shown) img.loading = 'eager';
    await Promise.all(shown.map(wait));
  });
}

/** Makes the window as tall as the page, so the sidebar and anything that sticks reach all the way down. */
async function fitWindow(page) {
  const { width, height } = page.viewportSize();
  for (let i = 0; i < 3; i++) {
    const needed = await page.evaluate(() => document.documentElement.scrollHeight);
    if (needed <= page.viewportSize().height) break;
    await page.setViewportSize({ width, height: Math.max(height, needed) });
    await page.waitForTimeout(200);
  }
  await settle(page);
}

// A browser can't draw more pixels than this in one go: below it, the picture starts over from the top.
const MAX_PIXELS = 16000;

/** A picture of the whole page, taken in pieces when it is too tall for one. */
async function shootPage(page, how, scale) {
  const { width, height } = page.viewportSize();
  const step = Math.floor(MAX_PIXELS / scale);
  if (height <= step) {
    return page.screenshot({ ...how, fullPage: true });
  }
  // Bars that stick to the edge of the window would show up in the middle of the picture.
  await page.evaluate(() => {
    for (const el of document.querySelectorAll('body *')) {
      if (getComputedStyle(el).position === 'sticky') el.style.position = 'static';
    }
  });
  const pieces = [];
  for (let top = 0; top < height; top += step) {
    const piece = Math.min(step, height - top);
    await page.setViewportSize({ width, height: piece });
    await page.evaluate((y) => {
      document.documentElement.style.overflow = 'hidden';
      document.body.style.transform = `translateY(-${y}px)`;
    }, top);
    await page.waitForTimeout(200);
    pieces.push((await page.screenshot(how)).toString('base64'));
  }
  const joiner = await page.context().newPage();
  try {
    const joined = await joiner.evaluate(async (list) => {
      const images = await Promise.all(
        list.map(async (data) => {
          const image = new Image();
          image.src = `data:image/png;base64,${data}`;
          await image.decode();
          return image;
        })
      );
      const canvas = document.createElement('canvas');
      canvas.width = images[0].width;
      canvas.height = images.reduce((sum, image) => sum + image.height, 0);
      const pen = canvas.getContext('2d', { willReadFrequently: true }); // drawn without the graphics card
      let y = 0;
      for (const image of images) {
        pen.drawImage(image, 0, y);
        y += image.height;
      }
      return canvas.toDataURL('image/png').split(',')[1];
    }, pieces);
    return Buffer.from(joined, 'base64');
  } finally {
    await joiner.close();
  }
}

async function signIn(page, base, username) {
  await page.goto(`${base}/login`);
  await page.fill('#li-user', username);
  await page.fill('#li-pass', password);
  await page.click('form[action="/login"] button[type=submit]');
  await page.waitForURL((url) => !url.pathname.startsWith('/login'));
}

async function main() {
  const chromium = await loadPlaywright();
  const sharp = loadSharp();
  // An old build would show pages of today with the styles of last week.
  console.log('Building the styles and scripts of the panel…');
  const css = ['-i', 'assets/css/input.css', '-o', 'public/css/app.css', '--minify'];
  runInRepo(path.join(path.dirname(require.resolve('@tailwindcss/cli/package.json')), 'dist', 'index.mjs'), css);
  runInRepo(path.join(here, 'build-js.js'), []);
  const port = Number(opts.port);
  const dataDir = path.join(work, 'data');
  const sizes = path.join(work, 'sizes.json');
  docker = await startDocker();
  console.log('Making the sample data…');
  fs.mkdirSync(dataDir);
  await seed(dataDir, sizes);
  const base = await startPanel(dataDir, sizes, port);

  const browser = await openBrowser(chromium);
  /** @type {Map<string, any>} one browser window per kind of screen and person */
  const contexts = new Map();
  const contextFor = async (screen, user) => {
    const key = `${screen} ${user}`;
    if (!contexts.has(key)) {
      const context = await browser.newContext({
        ...SCREENS[screen],
        colorScheme: 'dark',
        reducedMotion: 'reduce',
        locale: 'en-GB',
        timezoneId: 'Europe/London',
      });
      context.setDefaultTimeout(20_000);
      if (user) {
        const page = await context.newPage();
        await signIn(page, base, user);
        await page.close();
      }
      contexts.set(key, context);
    }
    return contexts.get(key);
  };

  /** A second panel that was never set up, for the pictures of the first start. */
  let emptyBase;
  const emptyPanel = async () => {
    if (!emptyBase) {
      const folder = path.join(work, 'empty');
      fs.mkdirSync(folder);
      fs.writeFileSync(path.join(work, 'no-sizes.json'), '{}');
      emptyBase = await startPanel(folder, path.join(work, 'no-sizes.json'), port + 1);
    }
    return emptyBase;
  };

  // The live numbers and player lists take a few seconds to arrive.
  await new Promise((resolve) => setTimeout(resolve, 12_000));

  /** Does something on the dashboard as somebody else. */
  const as = async (user, what) => {
    const page = await (await contextFor('desktop', user)).newPage();
    await page.goto(base);
    await what(page);
    await page.close();
  };

  const failed = [];
  for (const picture of wanted) {
    const name = picture.files[0];
    const context = await contextFor(picture.screen || 'desktop', picture.user === undefined ? 'alex' : picture.user);
    const page = await context.newPage();
    const problems = [];
    page.on('pageerror', (err) => problems.push(String(err)));
    try {
      const at = picture.emptyPanel ? await emptyPanel() : base;
      const answer = await page.goto(at + picture.path);
      if (!answer.ok()) throw new Error(`${picture.path} answered ${answer.status()}.`);
      await settle(page);
      if (picture.before) {
        await picture.before(page, { work, password, as });
        await settle(page);
      }
      if (picture.element) {
        // A card is as tall as the one beside it; on its own it needs only its own height.
        await page
          .locator(picture.element)
          .first()
          .evaluate((el) => (el.style.alignSelf = 'start'));
      }
      if (picture.full || picture.element) await fitWindow(page);
      await page.waitForTimeout(picture.wait || 300);
      await checkPage(page);
      // Finished tasks stay in the list at the top for ten minutes; the pictures before this one started them.
      const how = { animations: 'disabled', caret: 'hide', style: '#task-tray { display: none !important; }' };
      const png = picture.element
        ? await page.locator(picture.element).first().screenshot(how)
        : picture.full
          ? await shootPage(page, how, SCREENS[picture.screen || 'desktop'].deviceScaleFactor)
          : await page.screenshot(how);
      if (problems.length) throw new Error(`The page reported an error: ${problems.join('; ')}`);
      const saved = [];
      for (const file of picture.files) {
        saved.push(await savePicture(sharp, png, path.join(path.resolve(opts.out), `${file}.png`), opts.all));
      }
      console.log(`  ${picture.files.map((file, i) => (saved[i] ? file : `${file} (as before)`)).join(', ')}`);
    } catch (err) {
      failed.push(name);
      console.error(
        `  ${name} FAILED: ${String(err.message || err)
          .split('\n')
          .slice(0, 4)
          .join(' ')}`
      );
    } finally {
      await page.close();
    }
  }

  if (opts.keep) {
    console.log(`The panel stays at ${base}. Sign in as alex with ${password}. Ctrl+C ends it.`);
    await new Promise(() => {});
  }
  await browser.close();
  console.log(`${wanted.length - failed.length} of ${wanted.length} pictures taken.`);
  if (failed.length) process.exitCode = 1;
}

process.once('SIGINT', () => cleanUp().finally(() => process.exit(1)));
main()
  .catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  })
  .finally(cleanUp);
