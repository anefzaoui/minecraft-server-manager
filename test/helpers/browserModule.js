'use strict';

// Loads a browser module of public/js/lib that has no DOM and no imports, so a
// test runs the very file the page runs. Node would read a .js file of this
// CommonJS package as CommonJS; from a data: URL it is an ES module.

const fs = require('node:fs');
const path = require('node:path');

/** @param {string} name file name in public/js/lib, without .js */
module.exports = function browserModule(name) {
  const src = fs.readFileSync(path.join(__dirname, '../../public/js/lib', `${name}.js`), 'utf8');
  return import(`data:text/javascript,${encodeURIComponent(src)}`);
};
