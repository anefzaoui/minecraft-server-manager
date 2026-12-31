'use strict';

// Saves the pictures small enough for a repository, and leaves the ones alone that show the same as before.

const fs = require('node:fs');
const path = require('node:path');

const CLEARLY = 32; // of 255: more than the dots that stand in for the colors a picture has no room for
const HARDLY = 0.0005; // the share of clearly changed pixels below which the old file stays

/** The website brings sharp along, so the panel needs no package for this. */
function loadSharp() {
  try {
    return require(path.join(__dirname, '..', '..', 'website', 'node_modules', 'sharp'));
  } catch {
    throw new Error(
      'The packages of the website are missing, which make the pictures small. Run "pnpm install --frozen-lockfile" in the root folder of the repository, then start this again.'
    );
  }
}

/** Whether two pictures show the same. */
async function looksSame(sharp, one, other) {
  const read = (file) => sharp(file).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const [a, b] = await Promise.all([read(one), read(other)]);
  if (a.info.width !== b.info.width || a.info.height !== b.info.height) return false;
  let changed = 0;
  for (let i = 0; i < a.data.length; i += 3) {
    for (let c = i; c < i + 3; c++) {
      if (Math.abs(a.data[c] - b.data[c]) > CLEARLY) {
        changed++;
        break;
      }
    }
  }
  return changed < HARDLY * a.info.width * a.info.height;
}

/**
 * Saves one picture.
 * @param {any} sharp
 * @param {Buffer} png as the browser took it
 * @param {string} target
 * @param {boolean} [always] also when the file there looks the same
 * @returns {Promise<boolean>} false when the file there shows the same and stayed
 */
async function savePicture(sharp, png, target, always = false) {
  const small = await sharp(png).png({ palette: true, quality: 90, effort: 8, colours: 256, dither: 0.5 }).toBuffer();
  // Read first: sharp would keep the file open, and Windows can't replace an open file.
  const old = !always && fs.existsSync(target) && fs.readFileSync(target);
  if (old && (await looksSame(sharp, old, small).catch(() => false))) return false;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, small);
  return true;
}

module.exports = { loadSharp, savePicture };
