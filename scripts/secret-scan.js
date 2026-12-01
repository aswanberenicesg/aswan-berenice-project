#!/usr/bin/env node
'use strict';
/**
 * Secret scan over the working tree's tracked files and every blob in the Git history (all refs).
 * Prints only file, commit and rule names plus a masked preview, never the matched value itself.
 *
 *   node scripts/secret-scan.js          # exit 1 if anything that looks like a real secret is found
 *
 * Known test fixtures and documented placeholders are allowed explicitly below, so every exception
 * is visible and reviewed.
 */
const { execFileSync } = require('child_process');

const RULES = [
  { id: 'telegram-bot-token', re: /\b\d{8,10}:AA[A-Za-z0-9_-]{33}\b/g },
  { id: 'openai-key', re: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}\b/g },
  { id: 'google-oauth-client-secret', re: /\bGOCSPX-[A-Za-z0-9_-]{20,}\b/g },
  { id: 'google-api-key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { id: 'google-access-token', re: /\bya29\.[0-9A-Za-z_-]{20,}/g },
  { id: 'google-refresh-token', re: /\b1\/\/0[0-9A-Za-z_-]{30,}/g },
  { id: 'google-client-id', re: /\b\d{6,}-[a-z0-9]{32}\.apps\.googleusercontent\.com\b/g },
  { id: 'private-key', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/g },
  { id: 'github-token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{60,}\b/g },
  { id: 'aws-access-key', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { id: 'slack-token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g },
  { id: 'bcrypt-hash', re: /\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}/g },
  { id: 'postgres-url-with-password', re: /postgres(?:ql)?:\/\/[^:\s/]+:([^@\s]{6,})@/g },
  // KEY=value assignments for every secret variable this project uses.
  {
    id: 'secret-assignment',
    re: /\b(TELEGRAM_BOT_TOKEN|GOOGLE_OAUTH_CLIENT_SECRET|OPENAI_API_KEY|N8N_ENCRYPTION_KEY|POSTGRES_PASSWORD|N8N_DB_PASSWORD|ASWAN_DB_PASSWORD|ADMIN_BASIC_AUTH_HASH|BACKUP_PASSPHRASE|N8N_USER_MANAGEMENT_JWT_SECRET)\s*[=:]\s*["']?([^\s"'#]{8,})/g,
    group: 2,
  },
];

// Values that are deliberately fake (tests) or are documentation placeholders / variable references.
const ALLOWED_VALUE = [
  /^\$\{?[A-Z_]+/, // ${VAR} references
  /^\$\(/, // $(command) in scripts
  /^\?/, // ${VAR:?message} shell checks
  /^(REPLACE_WITH|GENERATE_ME)/, // .env.example placeholders
  /\.\.\.$|…$/, // documentation examples such as GOCSPX-... or 123456789:AA...
  /^[a-z0-9]+-ci-password$/, // throwaway passwords of the disposable CI database container
  /abcdefghijklmnop/, // redaction unit-test fixture
  /^<[^>]+>$/, // <placeholder>
  /^(change-?me|placeholder|example|unused|not-configured|redacted)/i,
  /E2E|e2e|NOT_REAL|not-real|xxxx/,
  /^AAAAAAAAAAAAAAAA/, // redaction unit-test fixture
  /^sk-e2e-test$/,
  /^sk-test-[A-Za-z0-9]*$/i,
  /^ya29\.(a0|test|fake|example)/i,
];
// Files whose matches are test fixtures for the redaction logic or this scanner itself.
const ALLOWED_FILE = [/^scripts\/secret-scan\.js$/];

function git(args, opts) {
  return execFileSync('git', args, Object.assign({ encoding: 'utf8', maxBuffer: 1 << 30 }, opts || {}));
}

/** Text files as-is; for binaries (e.g. .pyc), the printable runs, like `strings`. */
function printable(buf) {
  if (!buf.includes(0)) return buf.toString('utf8');
  return (buf.toString('latin1').match(/[\x20-\x7e]{8,}/g) || []).join('\n');
}

function mask(v) {
  const s = String(v);
  return s.length <= 6 ? '***' : `${s.slice(0, 3)}…(${s.length} chars)`;
}

function scanText(textContent, where, findings) {
  if (ALLOWED_FILE.some((r) => r.test(where.path))) return;
  for (const rule of RULES) {
    rule.re.lastIndex = 0;
    let m;
    while ((m = rule.re.exec(textContent))) {
      const value = rule.group ? m[rule.group] : m[1] || m[0];
      if (ALLOWED_VALUE.some((r) => r.test(value))) continue;
      const line = textContent.slice(0, m.index).split('\n').length;
      findings.push({ rule: rule.id, path: where.path, line, commit: where.commit || null, preview: mask(value) });
    }
  }
}

function main() {
  const findings = [];
  const seen = new Set();

  // 1. Working tree: tracked files.
  const tracked = git(['ls-files', '-z']).split('\0').filter(Boolean);
  for (const p of tracked) {
    let content;
    try { content = require('fs').readFileSync(p); } catch (e) { continue; }
    scanText(printable(content), { path: p }, findings);
  }

  // 2. History: every blob reachable from every ref, with the first commit that introduced it.
  const commits = git(['rev-list', '--all']).split('\n').filter(Boolean);
  let blobs = 0;
  for (const c of commits) {
    const tree = git(['ls-tree', '-r', '-z', c]).split('\0').filter(Boolean);
    for (const entry of tree) {
      const [meta, p] = entry.split('\t');
      const [, type, sha] = meta.split(' ');
      if (type !== 'blob' || seen.has(sha)) continue;
      seen.add(sha);
      blobs++;
      const buf = execFileSync('git', ['cat-file', 'blob', sha], { maxBuffer: 1 << 30 });
      scanText(printable(buf), { path: p, commit: c.slice(0, 7) }, findings);
    }
  }
  // 3. Commit messages.
  scanText(git(['log', '--all', '--format=%H %B']), { path: '(commit messages)' }, findings);

  const unique = [];
  const keys = new Set();
  for (const f of findings) {
    const k = `${f.rule}|${f.path}|${f.preview}`;
    if (!keys.has(k)) { keys.add(k); unique.push(f); }
  }
  console.log(`secret-scan: ${tracked.length} tracked files, ${commits.length} commits, ${blobs} unique blobs, ${RULES.length} rules`);
  if (!unique.length) {
    console.log('secret-scan: no secrets found');
    return 0;
  }
  for (const f of unique) {
    console.log(`FOUND ${f.rule} in ${f.path}:${f.line}${f.commit ? ` (commit ${f.commit})` : ''} value ${f.preview}`);
  }
  return 1;
}

process.exit(main());
