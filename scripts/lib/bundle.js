'use strict';
/**
 * Tiny CommonJS bundler for n8n Code nodes. n8n's Code node cannot `require` local
 * files, so the tested modules in src/ are inlined into each Code node that uses them.
 * The same source is therefore unit-tested in Node and executed inside n8n.
 */
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', '..', 'src');

function resolveId(fromId, request) {
  if (!request.startsWith('.')) throw new Error(`Only relative requires are allowed in src/ (${fromId} -> ${request})`);
  const base = path.posix.dirname(fromId);
  return path.posix.normalize(path.posix.join(base, request)).replace(/\.js$/, '');
}

function collect(id, seen, order) {
  if (seen.has(id)) return;
  seen.add(id);
  const file = path.join(SRC, `${id}.js`);
  const code = fs.readFileSync(file, 'utf8');
  const re = /require\(\s*['"]([^'"]+)['"]\s*\)/g;
  let m;
  while ((m = re.exec(code))) collect(resolveId(id, m[1]), seen, order);
  order.push({ id, code });
}

/**
 * @param {string[]} entries module ids relative to src/, e.g. ['gmail/parse']
 * @returns {string} JavaScript defining `__aswan(id)` that returns module exports
 */
function bundle(entries) {
  const seen = new Set();
  const order = [];
  for (const e of entries) collect(e, seen, order);
  const defs = order.map(({ id, code }) => {
    const body = code.replace(/^'use strict';\s*/m, '').replace(/require\(\s*['"]([^'"]+)['"]\s*\)/g,
      (s, req) => `__aswan(${JSON.stringify(resolveId(id, req))})`);
    return `__defs[${JSON.stringify(id)}] = function (module, exports) {\n${body}\n};`;
  });
  return [
    '// ---- bundled from src/ by scripts/build-workflows.js (do not edit here; edit src/ and rebuild)',
    'const __defs = {};',
    'const __cache = {};',
    'function __aswan(id) {',
    '  if (__cache[id]) return __cache[id].exports;',
    '  const module = { exports: {} };',
    '  __cache[id] = module;',
    '  __defs[id](module, module.exports);',
    '  return module.exports;',
    '}',
    ...defs,
    '// ---- end of bundle',
  ].join('\n');
}

module.exports = { bundle };
