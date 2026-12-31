'use strict';

// Loads a browser module of public/js/lib that has no DOM (nor do the ones it
// imports), so a test runs the very file the page runs. Node would read a .js file
// of this CommonJS package as CommonJS; from a data: URL it is an ES module.

const fs = require('node:fs');
const path = require('node:path');

/** A data: URL has no folder: an import from './x.js' becomes one of x's own URL. */
function urlOf(name) {
  const src = fs
    .readFileSync(path.join(__dirname, '../../public/js/lib', `${name}.js`), 'utf8')
    .replace(/^(import .* from )'\.\/([\w-]+)\.js';$/gm, (_all, head, other) => `${head}'${urlOf(other)}';`);
  return `data:text/javascript,${encodeURIComponent(src).replaceAll("'", '%27')}`;
}

/** @param {string} name file name in public/js/lib, without .js */
module.exports = function browserModule(name) {
  return import(urlOf(name));
};
