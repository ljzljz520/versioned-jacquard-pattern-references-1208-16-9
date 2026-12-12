'use strict';

// Build the browser bundle by concatenating the engine modules behind a tiny
// CommonJS shim.  The browser runs the exact same parser.js, huabook.js and
// session.js as the Node tests -- there is no second implementation.

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const MODULES = [
  ['src/format', 'format'],
  ['src/crc32', 'crc32'],
  ['src/utf8', 'utf8'],
  ['src/parser', 'parser'],
  ['src/huabook', 'huabook'],
  ['src/session', 'session'],
];

function build() {
  const parts = [];
  parts.push('(function(){');
  parts.push('var __mods={},__cache={};');
  parts.push('function __req(name){if(__cache[name])return __cache[name].exports;');
  parts.push('var m={exports:{}};__cache[name]=m;__mods[name](m,m.exports,__req);return m.exports;}');
  for (const [file, name] of MODULES) {
    const src = fs.readFileSync(path.join(ROOT, file + '.js'), 'utf8')
      .replace(/^#!.*\n/, '')
      .replace(/require\('\.\/([a-z0-9]+)'\)/g, "__req('$1')")
      .replace(/require\('\.\/parser'\)/g, "__req('parser')");
    parts.push(`__mods['${name}']=function(module,exports,require){\n${src}\n};`);
  }
  parts.push('window.HuaEngine=__req("session");');
  parts.push('})();');
  return parts.join('\n');
}

const out = build();
fs.mkdirSync(path.join(ROOT, 'public'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'public', 'bundle.js'), out);
console.log('wrote public/bundle.js', out.length, 'bytes');

module.exports = { build };
