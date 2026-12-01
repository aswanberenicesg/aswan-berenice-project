'use strict';
/**
 * Regression tests for scripts/secret-scan.js. Every synthetic secret here is generated at run time
 * (random characters around the words under test), so no secret-shaped literal exists in the repository.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const scan = require('../../scripts/secret-scan');

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
function rand(n, alphabet) {
  const a = alphabet || ALNUM;
  let s = '';
  for (let i = 0; i < n; i++) s += a[Math.floor(Math.random() * a.length)];
  return s;
}
/** Random string of length n that contains `word` somewhere in the middle. */
function withWord(n, word) {
  const left = Math.floor((n - word.length) / 2);
  return rand(left) + word + rand(n - word.length - left);
}
// Variable names are joined at run time so this file does not itself contain NAME=value pairs.
const TG = ['TELEGRAM', 'BOT', 'TOKEN'].join('_');
const OAI = ['OPENAI', 'API', 'KEY'].join('_');

function findings(content, file) {
  const out = [];
  scan.scanText(content, { path: file || 'src/somewhere.js' }, out);
  return out;
}

// The words that the old allow-list exempted as substrings, plus other fixture-like fragments.
const WORDS = ['e2e', 'E2E', 'xxxx', 'NOT_REAL', 'not-real', 'abcdefghijklmnop', 'ci-password', 'placeholder', 'example', 'redacted', 'GENERATE_ME', 'test'];

test('synthetic secrets containing fixture-like words are still detected (every rule shape)', () => {
  for (const w of WORDS) {
    const cases = {
      'telegram-bot-token': `${rand(9, '123456789')}:AA${withWord(33, w.replace(/[^A-Za-z0-9_-]/g, ''))}`,
      'openai-key': `sk-proj-${withWord(40, w)}`,
      'google-oauth-client-secret': `GOCSPX-${withWord(28, w)}`,
      'google-access-token': `ya29.${withWord(60, w)}`,
    };
    for (const [rule, secret] of Object.entries(cases)) {
      const f = findings(`const k = "${secret}";\n`);
      assert.ok(f.some((x) => x.rule === rule), `${rule} containing "${w}" must be detected`);
    }
    for (const v of ['TELEGRAM_BOT_TOKEN', 'OPENAI_API_KEY', 'N8N_ENCRYPTION_KEY', 'POSTGRES_PASSWORD', 'GOOGLE_OAUTH_CLIENT_SECRET']) {
      const f = findings(`${v}=${withWord(32, w.replace(/[^A-Za-z0-9_-]/g, ''))}\n`, '.env.example');
      assert.ok(f.some((x) => x.rule === 'secret-assignment'), `${v} value containing "${w}" must be detected, even in .env.example`);
    }
  }
});

test('a secret that merely starts or ends like an allowed fixture is detected', () => {
  for (const v of ['sk-e2e-test' + rand(12), 'e2e-client-secret' + rand(8), 'admin-ci-password' + rand(6), rand(6) + '-ci-password',
    'REPLACE_WITH_BCRYPT_HASH' + rand(4), 'GENERATE_ME' + rand(10), '?N8N_DB_PASSWORD' + rand(6)]) {
    assert.equal(scan.isAllowed(v, '.env.example'), false, `${v.slice(0, 6)}… must not be allowed`);
  }
});

test('exact fixtures are allowed only in their own file', () => {
  for (const a of scan.ALLOWED_EXACT) {
    assert.equal(scan.isAllowed(a.value, a.paths[0]), true);
    assert.equal(scan.isAllowed(a.value, 'src/app.js'), false, 'same value in another file is reported');
  }
  // the e2e Telegram fixture is reported anywhere else
  const fixture = scan.ALLOWED_EXACT.find((a) => a.paths.includes('tests/e2e/run.sh') && a.value.includes(':AA')).value;
  assert.ok(findings(`${TG}=${fixture}\n`, 'docker-compose.yml').length > 0);
  assert.equal(findings(`${TG}=${fixture}\n`, 'tests/e2e/run.sh').length, 0);
});

test('references are allowed only when they are pure references', () => {
  for (const ok of ['${POSTGRES_PASSWORD}', '${OPENAI_API_KEY:-}', '${{ secrets.OPENAI_API_KEY }}', '$(rand)', '${N8N_ENCRYPTION_KEY:?set']) {
    assert.equal(scan.isAllowed(ok, 'docker-compose.yml'), true, ok);
  }
  const secret = `sk-proj-${rand(40)}`;
  for (const bad of ['${' + OAI + ':-' + secret + '}', '${' + OAI + '-' + rand(20) + '}', `$(echo ${rand(20)})`, `\${X:?${rand(20)}`]) {
    assert.equal(scan.isAllowed(bad, 'docker-compose.yml'), false, 'a reference that embeds a value is scanned');
  }
});

test('Telegram tokens inside bot API URLs are detected', () => {
  const token = `${rand(10, '123456789')}:AA${rand(33)}`;
  const f = findings(`fetch("https://api.telegram.org/bot${token}/sendMessage")`);
  assert.ok(f.some((x) => x.rule === 'telegram-bot-token'));
});

test('output never contains the secret itself', () => {
  const secret = `sk-proj-${withWord(40, 'e2e')}`;
  const f = findings(`k=${secret}`);
  assert.ok(f.length);
  for (const x of f) assert.ok(!JSON.stringify(x).includes(secret.slice(5)), 'only a masked preview is reported');
});

test('full run: a secret committed and then deleted is still found in history, masked in output', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aswan-scan-'));
  const g = (...args) => execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...args], { cwd: dir, stdio: 'pipe' });
  try {
    g('init', '-q');
    const token = `${rand(10, '123456789')}:AA${withWord(33, 'E2E')}`;
    const key = `sk-proj-${withWord(40, 'xxxx')}`;
    fs.writeFileSync(path.join(dir, 'config.env'), `${TG}=${token}\n${OAI}=${key}\n`);
    g('add', '.');
    g('commit', '-qm', 'add');
    g('rm', '-q', 'config.env');
    g('commit', '-qm', 'remove');
    const r = spawnSync(process.execPath, [path.join(__dirname, '..', '..', 'scripts', 'secret-scan.js')], { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 1, 'scan fails');
    assert.match(r.stdout, /FOUND telegram-bot-token in config\.env/);
    assert.match(r.stdout, /FOUND openai-key in config\.env/);
    assert.ok(!r.stdout.includes(token) && !r.stdout.includes(key), 'secrets are not printed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
