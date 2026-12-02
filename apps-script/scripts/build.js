#!/usr/bin/env node
'use strict';
/**
 * Bundle apps-script/src/*.gs (in file-name order) into apps-script/dist/Code.gs, the single file a user
 * pastes into the Apps Script editor, and copies appsscript.json next to it (dist/ is a complete project,
 * also usable with clasp). `--check` fails if dist/Code.gs is out of date (used in CI).
 */
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const srcDir = path.join(root, 'src');
const out = path.join(root, 'dist', 'Code.gs');
const manifestSrc = path.join(root, 'appsscript.json');
const manifestOut = path.join(root, 'dist', 'appsscript.json');

function bundle() {
  const files = fs.readdirSync(srcDir).filter((f) => f.endsWith('.gs')).sort();
  const header = [
    '/**',
    ' * Aswan Berenice Project - Google Apps Script edition.',
    ' * GENERATED FILE: built from apps-script/src by `node apps-script/scripts/build.js`. Do not edit here.',
    ' * Paste this whole file into the Apps Script editor as Code.gs. No secrets are in this file:',
    ' * all settings and keys go in Project Settings -> Script properties.',
    ' */',
    '',
  ].join('\n');
  return header + files.map((f) => `// ===== ${f} =====\n${fs.readFileSync(path.join(srcDir, f), 'utf8').trimEnd()}\n`).join('\n');
}

const content = bundle();
if (process.argv.includes('--check')) {
  const current = fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : '';
  const manifest = fs.existsSync(manifestOut) ? fs.readFileSync(manifestOut, 'utf8') : '';
  if (current !== content || manifest !== fs.readFileSync(manifestSrc, 'utf8')) {
    console.error('apps-script/dist is out of date. Run: node apps-script/scripts/build.js');
    process.exit(1);
  }
  console.log('apps-script/dist is up to date');
} else {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, content);
  fs.copyFileSync(manifestSrc, manifestOut);
  console.log(`wrote ${path.relative(process.cwd(), out)} (${content.length} chars)`);
}

module.exports = { bundle };
