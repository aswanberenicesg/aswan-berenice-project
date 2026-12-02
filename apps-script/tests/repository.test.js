'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { createWorld } = require('./harness');

const APP = path.join(__dirname, '..');
const REPO = path.join(APP, '..');
const read = (p) => fs.readFileSync(path.join(APP, p), 'utf8');

function walk(dir, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.git')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

test('dist/ (the deployed files) is built from src/ and up to date', () => {
  execFileSync(process.execPath, [path.join(APP, 'scripts', 'build.js'), '--check']);
});

test('manifest: V8, Africa/Cairo, Gmail v1 + Drive v3 advanced services, exactly the minimal OAuth scopes', () => {
  const m = JSON.parse(read('appsscript.json'));
  assert.equal(m.runtimeVersion, 'V8');
  assert.equal(m.timeZone, 'Africa/Cairo');
  const services = m.dependencies.enabledAdvancedServices.map((s) => `${s.userSymbol}:${s.version}`).sort();
  assert.deepEqual(services, ['Drive:v3', 'Gmail:v1']);
  assert.deepEqual(m.oauthScopes.slice().sort(), [
    'https://www.googleapis.com/auth/drive.appdata',
    'https://www.googleapis.com/auth/drive.metadata.readonly',
    'https://www.googleapis.com/auth/gmail.readonly',
    'https://www.googleapis.com/auth/script.external_request',
    'https://www.googleapis.com/auth/script.scriptapp',
  ]);
  assert.equal(m.webapp, undefined, 'no public web app');
});

test('code uses no broad-scope services, no web app entry points and no dynamic code', () => {
  const code = read('dist/Code.gs');
  for (const banned of ['GmailApp', 'DriveApp', 'MailApp', 'SpreadsheetApp', 'DocumentApp', 'eval(', 'new Function', 'function doPost', 'function doGet', 'Attachments.get']) {
    assert.ok(!code.includes(banned), `found ${banned}`);
  }
});

test('Run menu exposes only the documented functions (internal ones end with _)', () => {
  const code = read('dist/Code.gs');
  const publicFns = Array.from(code.matchAll(/^function ([A-Za-z0-9_]+)\(/gm)).map((m) => m[1]).filter((n) => !n.endsWith('_'));
  assert.deepEqual(publicFns.sort(), ['QuotaError', 'getMyTelegramId', 'pauseMonitoring', 'resumeMonitoring', 'runIntegrationTests', 'sendDailyDigestPreview', 'setup', 'showStatus', 'skipBacklogAndResumeFromNow', 'tick', 'uninstall'].sort());
  const w = createWorld();
  for (const fn of publicFns) assert.equal(typeof w.ctx[fn], 'function');
});

test('no secrets in the Apps Script edition (project secret-scan rules)', () => {
  const { RULES, scanText } = require(path.join(REPO, 'scripts', 'secret-scan.js'));
  assert.ok(RULES.length >= 10);
  const findings = [];
  for (const file of walk(APP, [])) {
    if (!/\.(gs|js|json|md|example)$/.test(file)) continue;
    scanText(fs.readFileSync(file, 'utf8'), { path: path.relative(REPO, file) }, findings);
  }
  assert.deepEqual(findings, []);
});

test('script properties template has empty secrets and the documented defaults', () => {
  const t = JSON.parse(read('config/script-properties.example.json'));
  for (const k of ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_OWNER_ID', 'GEMINI_API_KEY', 'OPENAI_API_KEY']) assert.equal(t[k], '', k);
  assert.equal(t.AI_ENABLED, 'false');
  assert.equal(t.AI_PROVIDER, 'gemini');
  assert.equal(t.AI_MAX_INPUT_CHARS, '12000');
  assert.equal(t.TIMEZONE, 'Africa/Cairo');
  assert.equal(t.DAILY_DIGEST_HOUR, '21');
  const w = createWorld();
  const defaults = w.run('CONFIG_DEFAULTS');
  assert.deepEqual(Object.keys(t).sort(), Object.keys(defaults).sort(), 'template lists every setting');
  for (const k of Object.keys(t)) assert.equal(t[k], defaults[k], `default of ${k}`);
});

test('the n8n edition is still present (rollback stays possible)', () => {
  for (const p of ['docker-compose.yml', 'scripts/build-workflows.js', 'database/migrations/001_schema.sql', 'src/gmail/parse.js']) {
    assert.ok(fs.existsSync(path.join(REPO, p)), p);
  }
  assert.equal(fs.readdirSync(path.join(REPO, 'n8n', 'workflows')).filter((f) => f.endsWith('.json')).length, 8);
});
