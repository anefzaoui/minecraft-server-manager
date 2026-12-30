'use strict';

// One file from the internet into a folder: the way every mod, plugin, pack and world the panel
// fetches comes in. Large files go through Mister Download Manager (./mdm.js); the panel's own
// downloader takes the small ones, and everything when MDM isn't there or gives up.
//
// Whichever it is, the caller's limits hold (size, disk, quota), the address is checked at every
// hop (utils/urlGuard), and the file's checksum is taken from what is on the disk.

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { Transform } = require('node:stream');
const httpError = require('../utils/httpError');
const { safeFetch } = require('../utils/urlGuard');
const mdm = require('./mdm');
const logger = require('../logger')(path.basename(__filename));

const USER_AGENT = `MinecraftServerManager/${require('../../package.json').version}`;

// Below this, one connection is as quick: MDM 0.6 needs half a second to start and end a download
// (https://github.com/anefzaoui/misterdownloadmanager/issues/4041).
const MDM_FROM_BYTES = 4 * 1024 ** 2;
// The panel's own downloader: no new byte for this long and the connection counts as dead.
const IDLE_MS = 60 * 1000;
// How often in a row it goes on after a cut that brought nothing new.
const TRIES = 5;

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A request that is given up when nothing arrives for `idleMs`; `alive()` starts the wait again. */
async function request(url, headers, { idleMs, allowPrivate }) {
  const controller = new AbortController();
  /** @type {NodeJS.Timeout} */
  let timer;
  const alive = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new Error('The connection went quiet.')), idleMs);
  };
  const stop = () => {
    clearTimeout(timer);
    controller.abort();
  };
  alive();
  try {
    const res = await safeFetch(url, {
      headers: { 'User-Agent': USER_AGENT, ...headers },
      signal: controller.signal,
      allowPrivate,
    });
    return { res, alive, stop };
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}

/** The server said no: asking again changes nothing. */
const refused = (url, status) =>
  Object.assign(httpError(502, `Download failed: HTTP ${status} from ${new URL(url).host}.`), { final: true });

/** Whether trying again is pointless: a limit, a refused address, a server's no. The network's troubles are not. */
const isFinal = (err) => Boolean(err && (err.final || (err.status && err.status !== 502)));

/**
 * The panel's own way: one connection, going on where it stopped when the server allows it.
 * `first` is a request already answered, so a small file costs one.
 */
async function direct(url, file, first, { totalBytes, onProgress, retryMs, net }) {
  const get = (name) => first.res.headers.get(name);
  // The same file as before, or from the start: a changed one must never be glued together.
  const strongTag = /^"/.test(String(get('etag') || '')) ? get('etag') : null;
  const validator = strongTag || get('last-modified');
  let receivedBytes = 0;
  let failures = 0;
  let current = first;
  for (;;) {
    const before = receivedBytes;
    try {
      if (!current) {
        const resume = receivedBytes > 0 && validator;
        if (!resume) receivedBytes = 0;
        current = await request(
          url,
          resume ? { Range: `bytes=${receivedBytes}-`, 'If-Range': String(validator) } : {},
          net
        );
        const { res } = current;
        if (res.status === 206) {
          const from = /^bytes (\d+)-/.exec(String(res.headers.get('content-range') || ''));
          if (!from || Number(from[1]) !== receivedBytes) throw new Error('The server sent another part of the file.');
        } else if (res.ok) {
          receivedBytes = 0;
        } else if (res.status >= 500 || res.status === 429 || res.status === 408) {
          throw new Error(`HTTP ${res.status}`);
        } else {
          throw refused(url, res.status);
        }
      }
      const { res, alive } = current;
      const counter = new Transform({
        transform(chunk, _enc, cb) {
          alive();
          receivedBytes += chunk.length;
          try {
            onProgress({ receivedBytes, totalBytes });
          } catch (err) {
            return cb(err);
          }
          cb(null, chunk);
        },
      });
      await pipeline(res.body, counter, fs.createWriteStream(file, { flags: receivedBytes > 0 ? 'a' : 'w' }));
      if (totalBytes && receivedBytes < totalBytes) throw new Error('The connection ended early.');
      return;
    } catch (err) {
      if (isFinal(err)) throw err;
      failures = receivedBytes > before ? 1 : failures + 1;
      if (failures >= TRIES) {
        logger.warn('A download kept breaking off.', { host: new URL(url).host, receivedBytes, err: err.message });
        throw httpError(502, `The download from ${new URL(url).host} kept breaking off. Try again later.`);
      }
      // What reached the disk counts, not what was on its way there.
      receivedBytes = (await fsp.stat(file).catch(() => null))?.size || 0;
      await pause(retryMs * 2 ** (failures - 1));
    } finally {
      current?.stop();
      current = null;
    }
  }
}

/** The file's digests, read back from the disk. */
async function digests(file, algorithms) {
  const hashes = algorithms.map((name) => ({ name, hash: crypto.createHash(name) }));
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 1024 ** 2 })) {
    for (const { hash } of hashes) hash.update(chunk);
  }
  return Object.fromEntries(hashes.map(({ name, hash }) => [name, hash.digest('hex')]));
}

/**
 * Download `url` into `dir`, a folder made for it that the caller removes.
 * `checkSize(bytes)` runs when the size is known, before anything is written, and may throw;
 * `maxBytes` holds whatever the server says. The options after `onProgress` are for tests.
 * @param {string} url
 * @param {string} dir
 * @param {{ maxBytes: number, checkSize?: (bytes: number) => unknown, algorithms?: string[],
 *   onProgress?: (p: { receivedBytes: number, totalBytes: number }) => void,
 *   idleMs?: number, retryMs?: number, mdmFrom?: number, allowPrivate?: boolean }} options
 * @returns {Promise<{ file: string, size: number, digests: Record<string, string>, via: 'mdm' | 'panel' }>}
 */
async function fetchFile(url, dir, options) {
  const { maxBytes, checkSize = () => {}, algorithms = ['sha256'], onProgress = () => {} } = options;
  const { idleMs = IDLE_MS, retryMs = 1000, mdmFrom = MDM_FROM_BYTES, allowPrivate = false } = options;
  const net = { idleMs, allowPrivate };
  let first = null;
  for (let failures = 1; !first; failures++) {
    try {
      first = await request(url, {}, net);
      const { status } = first.res;
      if ((status >= 500 || status === 429) && failures < TRIES) throw new Error(`HTTP ${status}`);
    } catch (err) {
      first?.stop();
      first = null;
      if (isFinal(err)) throw err;
      if (failures >= TRIES) throw httpError(502, `Could not reach ${new URL(url).host}. Try again later.`);
      await pause(retryMs * 2 ** (failures - 1));
    }
  }
  const { res } = first;
  const limited = (p) => {
    // Hard stop: a declared size can lie or be missing.
    if (p.receivedBytes > maxBytes) throw httpError(413, 'Download aborted because the file is larger than allowed.');
    onProgress(p);
  };
  try {
    if (!res.ok) throw refused(url, res.status);
    const totalBytes = Number(res.headers.get('content-length')) || 0;
    if (totalBytes) await checkSize(totalBytes);

    let file = '';
    /** @type {'mdm' | 'panel'} */
    let via = 'panel';
    if (totalBytes >= mdmFrom && (await mdm.find())) {
      first.stop();
      const own = path.join(dir, 'mdm');
      await fsp.mkdir(own);
      try {
        file = await mdm.download(url, own, { userAgent: USER_AGENT, onProgress: limited, allowPrivate });
        via = 'mdm';
        if ((await fsp.stat(file)).size !== totalBytes) throw new Error('The size is not the one the server said.');
      } catch (err) {
        if (isFinal(err)) throw err;
        logger.warn('Mister Download Manager could not finish a download, so the panel downloads it itself.', {
          host: new URL(url).host,
          totalBytes,
          err: err.message,
        });
        file = '';
        await fsp.rm(own, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
        first = null;
      }
    }
    if (!file) {
      via = 'panel';
      file = path.join(dir, 'panel.bin');
      first ||= await request(url, {}, net);
      if (!first.res.ok) throw refused(url, first.res.status);
      await direct(url, file, first, { totalBytes, onProgress: limited, retryMs, net });
    }
    return { file, size: (await fsp.stat(file)).size, digests: await digests(file, algorithms), via };
  } finally {
    first?.stop();
  }
}

module.exports = { fetchFile, USER_AGENT, MDM_FROM_BYTES };
