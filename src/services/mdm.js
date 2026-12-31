'use strict';

// Mister Download Manager (https://github.com/anefzaoui/misterdownloadmanager), the panel's
// downloader for large files: several connections at once, and a cut connection goes on where it
// stopped. The panel's image carries a pinned version (scripts/fetch-mdm.js); without it, or when
// it fails, src/services/downloader.js uses the panel's own.

const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const config = require('../config');
const httpError = require('../utils/httpError');
const { startGuardProxy } = require('../utils/guardProxy');
const logger = require('../logger')(path.basename(__filename));

const CONNECTIONS = 8;
// No new byte for this long and the download counts as stuck.
const STALL_MS = 90 * 1000;

/**
 * How to start MDM from its folder. In the panel's image, which has no glibc, the folder brings the
 * few system files MDM needs in lib/, and their loader starts it.
 * @param {string} folder
 * @returns {{ file: string, args: string[] } | null}
 */
function commandIn(folder) {
  const program = path.join(
    folder,
    process.platform === 'win32' ? 'misterdownloadmanager-cli.exe' : 'misterdownloadmanager'
  );
  if (!fs.existsSync(program)) return null;
  if (process.platform === 'win32') return { file: program, args: [] };
  const lib = path.join(folder, 'lib');
  const loader = fs.existsSync(lib) && fs.readdirSync(lib).find((name) => /^ld-linux.*\.so\.\d+$/.test(name));
  if (!loader) return { file: program, args: ['--cli'] };
  return { file: path.join(lib, loader), args: ['--library-path', lib, program, '--cli'] };
}

/** Only what the program needs: the panel's own settings, keys among them, are none of its business. */
function cleanEnv(home, extra = {}) {
  /** @type {Record<string, string>} */
  const env = { HOME: home, MDM_DATA_DIR: path.join(home, 'mdm'), ...extra };
  for (const name of ['PATH', 'LANG', 'SystemRoot', 'TEMP', 'TMP', 'SSL_CERT_FILE', 'SSL_CERT_DIR']) {
    const value = process.env[name];
    if (value) env[name] = value;
  }
  return env;
}

/** @type {Promise<{ command: { file: string, args: string[] }, version: string } | null> | null} */
let found = null;

/** The MDM this panel has, tried once: its command and version, or null. */
function find() {
  found ||= (async () => {
    if (!config.mdmPath) return null;
    const command = commandIn(config.mdmPath);
    if (!command) return null;
    try {
      const version = await new Promise((resolve, reject) => {
        execFile(
          command.file,
          [...command.args, '--version'],
          { timeout: 20_000, windowsHide: true, env: cleanEnv(config.dataDir) },
          (err, stdout) => {
            const m = /(\d+\.\d+\.\d+\S*)/.exec(String(stdout));
            if (err || !m) reject(err || new Error('No version in its answer.'));
            else resolve(m[1]);
          }
        );
      });
      logger.info('Large downloads go through Mister Download Manager.', { version });
      return { command, version };
    } catch (err) {
      logger.warn('Mister Download Manager does not start, so the panel downloads by itself.', { err: err.message });
      return null;
    }
  })();
  return found;
}

/** For the pages: `{ version }`, or null when the panel downloads by itself. */
async function status() {
  const mdm = await find();
  return mdm ? { version: mdm.version } : null;
}

/**
 * Download `url` into `dir` (an empty folder made for it). Resolves with the file's path; rejects
 * when MDM gave up, got stuck, or `onProgress` threw. Everything it wrote stays inside `dir`.
 * @param {string} url
 * @param {string} dir
 * @param {{ userAgent: string, onProgress?: (p: { receivedBytes: number, totalBytes: number }) => void,
 *   allowPrivate?: boolean, stallMs?: number }} options
 */
async function download(url, dir, { userAgent, onProgress = () => {}, allowPrivate = false, stallMs = STALL_MS }) {
  const mdm = await find();
  if (!mdm) throw new Error('Mister Download Manager is not available.');
  const target = path.join(dir, 'download.bin');
  const proxy = await startGuardProxy({ allowPrivate });
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(
        mdm.command.file,
        [
          ...mdm.command.args,
          '--json',
          'get',
          url,
          '-o',
          target,
          '-c',
          String(CONNECTIONS),
          '--user-agent',
          userAgent,
          '--proxy',
          proxy.url,
        ],
        {
          cwd: dir,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          env: cleanEnv(dir, { MDM_PROXY_PASSWORD: proxy.password }),
        }
      );
      let settled = false;
      let saved = '';
      let said = '';
      let seen = -1;
      /** @type {NodeJS.Timeout} */
      let timer;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!err) return resolve(saved);
        if (child.pid === undefined || child.exitCode !== null || child.signalCode) return reject(err);
        // Its folder is removed next, and Windows keeps a running program's folder: wait for the end.
        // Without a limit: on a busy computer it took 8 seconds, and a killed program does end.
        child.once('exit', () => reject(err));
        child.kill('SIGKILL');
      };
      const alive = () => {
        clearTimeout(timer);
        timer = setTimeout(() => finish(new Error('The download got stuck.')), stallMs);
      };
      alive();

      const onLine = (line) => {
        if (settled) return; // what it still says while it ends must not start the timer again
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          return;
        }
        if (event.event === 'progress') {
          const receivedBytes = Number(event.downloaded) || 0;
          if (receivedBytes === seen) return;
          seen = receivedBytes;
          alive();
          onProgress({ receivedBytes, totalBytes: Number(event.size) || 0 });
        } else if (event.event === 'done') {
          saved = String(event.path || '');
        } else if (event.error) {
          said = String(event.error);
        }
      };
      let rest = '';
      child.stdout.setEncoding('utf8').on('data', (chunk) => {
        const lines = (rest + chunk).split('\n');
        rest = lines.pop() || '';
        try {
          for (const line of lines) onLine(line);
        } catch (err) {
          finish(err); // the caller's own limit
        }
      });
      child.stderr.setEncoding('utf8').on('data', (chunk) => {
        if (said.length < 2000) said += chunk;
      });
      child.on('error', finish);
      child.on('close', (code) => {
        try {
          if (rest) onLine(rest);
        } catch (err) {
          return finish(err);
        }
        const refusal = proxy.refusal();
        if (code !== 0 && refusal) return finish(refusal);
        if (code !== 0) return finish(new Error(said.trim().slice(0, 500) || `It ended with code ${code}.`));
        const inside = saved && path.dirname(path.resolve(saved)) === path.resolve(dir);
        if (!inside) return finish(httpError(502, 'The downloaded file is not where it was asked to be.'));
        finish(null);
      });
    });
  } finally {
    proxy.close();
  }
}

/** For tests: another program in its place, or null for none. */
function use(command) {
  found = Promise.resolve(command && { command, version: 'test' });
}

module.exports = { find, status, download, commandIn, use };
