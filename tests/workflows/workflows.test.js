'use strict';
/** Static checks on the exported n8n workflows (import-readiness, wiring, secrets, code syntax). */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { build } = require('../../scripts/build-workflows');
const { WORKFLOW_IDS, CREDENTIALS } = require('../../scripts/lib/wf');

const DIR = path.join(__dirname, '..', '..', 'n8n', 'workflows');
const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.json')).sort();
const workflows = files.map((f) => ({ file: f, raw: fs.readFileSync(path.join(DIR, f), 'utf8') }))
  .map((w) => Object.assign(w, { json: JSON.parse(w.raw) }));

const ALLOWED_TYPES = {
  'n8n-nodes-base.scheduleTrigger': [1.2],
  'n8n-nodes-base.manualTrigger': [1],
  'n8n-nodes-base.executeWorkflowTrigger': [1.1],
  'n8n-nodes-base.errorTrigger': [1],
  'n8n-nodes-base.telegramTrigger': [1.2],
  'n8n-nodes-base.postgres': [2.6],
  'n8n-nodes-base.httpRequest': [4.2, 4.5],
  'n8n-nodes-base.code': [2],
  'n8n-nodes-base.if': [2.2],
  'n8n-nodes-base.executeWorkflow': [1.2],
  'n8n-nodes-base.telegram': [1.2],
  'n8n-nodes-base.stickyNote': [1],
};

test('the eight required workflows exist with the specified names', () => {
  assert.deepEqual(workflows.map((w) => w.json.name), [
    '01 - Gmail Monitoring', '02 - Google Drive Monitoring', '03 - AI Email Summarization',
    '04 - Telegram Notification Dispatcher', '05 - Daily Summary', '06 - Error Monitoring and Recovery',
    '07 - Telegram Commands', '08 - Initial Synchronization and Recovery',
  ]);
  assert.deepEqual(workflows.map((w) => w.json.id).sort(), Object.values(WORKFLOW_IDS).sort());
});

test('committed exports match the generator (no hand edits drift)', () => {
  const built = build();
  assert.deepEqual(built.map((b) => b.file).sort(), files);
  for (const b of built) assert.equal(fs.readFileSync(path.join(DIR, b.file), 'utf8'), b.json, `${b.file} is stale: run npm run build:workflows`);
});

for (const w of workflows) {
  test(`${w.file}: structure, wiring and settings`, () => {
    const wf = w.json;
    const names = new Set();
    for (const n of wf.nodes) {
      assert.ok(!names.has(n.name), `duplicate node ${n.name}`);
      names.add(n.name);
      assert.ok(ALLOWED_TYPES[n.type], `unexpected node type ${n.type}`);
      assert.ok(ALLOWED_TYPES[n.type].includes(n.typeVersion), `${n.name}: version ${n.typeVersion}`);
      assert.match(n.id, /^[0-9a-f-]{36}$/);
    }
    for (const [from, c] of Object.entries(wf.connections)) {
      assert.ok(names.has(from), `connection from unknown node ${from}`);
      for (const outs of c.main) for (const t of outs) assert.ok(names.has(t.node), `connection to unknown node ${t.node}`);
    }
    // every non-trigger, non-note node has an incoming connection
    const targets = new Set();
    for (const c of Object.values(wf.connections)) for (const outs of c.main) for (const t of outs) targets.add(t.node);
    for (const n of wf.nodes) {
      if (/Trigger$|stickyNote/.test(n.type)) continue;
      assert.ok(targets.has(n.name), `${n.name} is not connected`);
    }
    assert.equal(wf.settings.timezone, 'Africa/Cairo');
    assert.equal(wf.settings.executionOrder, 'v1');
    if (wf.id === WORKFLOW_IDS.errors) assert.equal(wf.settings.errorWorkflow, undefined);
    else assert.equal(wf.settings.errorWorkflow, WORKFLOW_IDS.errors);
    for (const n of wf.nodes.filter((x) => x.type === 'n8n-nodes-base.executeWorkflow')) {
      assert.ok(Object.values(WORKFLOW_IDS).includes(n.parameters.workflowId.value), `${n.name} calls unknown workflow`);
    }
  });

  test(`${w.file}: no secrets, credentials referenced by id/name only`, () => {
    const forbidden = [/sk-[A-Za-z0-9]{10,}/, /\d{6,}:[A-Za-z0-9_-]{30,}/, /ya29\.[A-Za-z0-9_-]{20,}/, /"password"\s*:/i, /"accessToken"\s*:/, /"clientSecret"\s*:/, /"apiKey"\s*:/, /GOCSPX-/];
    for (const re of forbidden) assert.ok(!re.test(w.raw), `${w.file} matches ${re}`);
    const known = Object.values(CREDENTIALS);
    for (const n of w.json.nodes) {
      for (const [type, ref] of Object.entries(n.credentials || {})) {
        assert.deepEqual(Object.keys(ref).sort(), ['id', 'name']);
        assert.ok(known.some((k) => k.type === type && k.id === ref.id && k.name === ref.name), `${n.name}: unknown credential ${type}`);
      }
    }
  });

  test(`${w.file}: Code nodes are valid JavaScript`, () => {
    const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
    for (const n of w.json.nodes.filter((x) => x.type === 'n8n-nodes-base.code')) {
      assert.doesNotThrow(() => new AsyncFunction('$input', '$', '$json', n.parameters.jsCode), `${n.name} has a syntax error`);
    }
  });

  test(`${w.file}: Postgres queries are parameterized function calls`, () => {
    for (const n of w.json.nodes.filter((x) => x.type === 'n8n-nodes-base.postgres')) {
      assert.equal(n.parameters.operation, 'executeQuery');
      assert.ok(!/\{\{/.test(n.parameters.query), `${n.name}: expressions must not be interpolated into SQL`);
      assert.match(n.parameters.query, /^SELECT aswan\./, `${n.name}: only aswan.* functions are called`);
    }
  });
}

test('Code node bundle executes: Gmail parse → format inside the bundled runtime', () => {
  const wf = workflows.find((w) => w.json.id === WORKFLOW_IDS.gmail).json;
  const node = wf.nodes.find((n) => n.name === 'Build notifications');
  const fx = require('../fixtures/gmail');
  const parse = require('../../src/gmail/parse');
  const parsed = parse.parseMessage(fx.message({ subject: 'Bundle check' }));
  const $ = (name) => ({
    first: () => ({ json: { ctx: { cfg: { timezone: 'Africa/Cairo' } } } }),
    all: () => (name === 'Parse messages' ? [{ json: { kind: 'notify', message_id: parsed.messageId, parsed } }] : []),
  });
  const $input = { all: () => [{ json: { message_id: parsed.messageId, summary: { summary: 'ملخص' } } }] };
  // eslint-disable-next-line no-new-func
  const out = new Function('$input', '$', node.parameters.jsCode)($input, $);
  assert.equal(out.length, 1);
  assert.equal(out[0].json.dedupe_key, `gmail:${parsed.messageId}`);
  assert.match(out[0].json.text, /Bundle check/);
});

const AI_HTTP = { gemini: 'Gemini generateContent', openai: 'OpenAI chat completion' };

function aiWorkflow() {
  return workflows.find((w) => w.json.id === WORKFLOW_IDS.ai).json;
}
function inputsOf(wf, nodeName) {
  const inputs = [];
  for (const [from, c] of Object.entries(wf.connections)) {
    (c.main || []).forEach((outs, idx) => (outs || []).forEach((t) => { if (t.node === nodeName) inputs.push([from, idx]); }));
  }
  return inputs;
}
/** Evaluate an IF node's "={{ expr }}" condition for one item, as n8n would. */
function ifTrue(wf, nodeName, json) {
  const node = wf.nodes.find((n) => n.name === nodeName);
  const expr = node.parameters.conditions.conditions[0].leftValue.replace(/^=\{\{\s*/, '').replace(/\s*\}\}$/, '');
  // eslint-disable-next-line no-new-func
  return Boolean(new Function('$json', `return (${expr});`)(json));
}
/** Follow one prepared item through the routing IFs; returns the HTTP node it reaches, or null. */
function route(wf, json) {
  if (!ifTrue(wf, 'AI enabled?', json)) return null;
  if (ifTrue(wf, 'Provider is Gemini?', json)) return AI_HTTP.gemini;
  if (ifTrue(wf, 'Provider is OpenAI?', json)) return AI_HTTP.openai;
  return null;
}
function runPrepare(wf, aiCfg, parsed) {
  const code = wf.nodes.find((n) => n.name === 'Prepare requests').parameters.jsCode;
  const $ = (name) => ({
    first: () => ({ json: { cfg: aiCfg === undefined ? {} : { ai: aiCfg } } }),
    all: () => (name === 'When called by 01' ? [{ json: { message_id: 'm1', parsed } }] : []),
  });
  // eslint-disable-next-line no-new-func
  return new Function('$', code)($);
}
const SECRET_EMAIL = { senderName: 'Sara', senderEmail: 'sara@example.com', subject: 'Secret subject', body: 'Secret body', snippet: 'short', attachmentNames: ['a.pdf'] };

test('privacy: only workflow 03 talks to an AI provider, through exactly one HTTP node per provider', () => {
  for (const w of workflows) {
    const s = JSON.stringify(w.json);
    const usesAI = [CREDENTIALS.openai.id, CREDENTIALS.gemini.id, 'openai_base', 'gemini_base'].some((x) => s.includes(x));
    assert.equal(usesAI, w.json.id === WORKFLOW_IDS.ai, `${w.json.name} must not reach an AI provider`);
  }
  const wf = aiWorkflow();
  const http = wf.nodes.filter((n) => n.type === 'n8n-nodes-base.httpRequest');
  assert.deepEqual(http.map((n) => n.name).sort(), Object.values(AI_HTTP).sort());
  const g = wf.nodes.find((n) => n.name === AI_HTTP.gemini);
  const o = wf.nodes.find((n) => n.name === AI_HTTP.openai);
  assert.equal(g.credentials.httpHeaderAuth.id, CREDENTIALS.gemini.id);
  assert.equal(o.credentials.httpHeaderAuth.id, CREDENTIALS.openai.id);
  assert.match(g.parameters.url, /cfg\.api\.gemini_base \+ \$json\.path/);
  assert.match(o.parameters.url, /cfg\.api\.openai_base \+ \$json\.path/);
  // Each HTTP node is reachable only from the TRUE output of its own provider check.
  assert.deepEqual(inputsOf(wf, AI_HTTP.gemini), [['Provider is Gemini?', 0]]);
  assert.deepEqual(inputsOf(wf, AI_HTTP.openai), [['Provider is OpenAI?', 0]]);
  assert.deepEqual(inputsOf(wf, 'Provider is Gemini?'), [['AI enabled?', 0]]);
  assert.deepEqual(inputsOf(wf, 'Provider is OpenAI?'), [['Provider is Gemini?', 1]]);
});

test('privacy: workflow 03 stores no execution data (it carries email text)', () => {
  const wf = aiWorkflow();
  assert.equal(wf.settings.saveDataSuccessExecution, 'none');
  assert.equal(wf.settings.saveDataErrorExecution, 'none');
});

test('privacy: AI disabled (any provider setting) reaches neither HTTP node and carries no email data', () => {
  const wf = aiWorkflow();
  for (const cfg of [undefined, {}, { enabled: false }, { enabled: 'true' }, { enabled: false, provider: 'openai' }, { enabled: false, provider: 'gemini' }]) {
    const out = runPrepare(wf, cfg, SECRET_EMAIL);
    assert.equal(out[0].json.skip, true);
    assert.equal(out[0].json.request, undefined);
    assert.equal(route(wf, out[0].json), null, 'no provider request');
    assert.ok(!JSON.stringify(out).includes('Secret'), 'no subject/body passed along when disabled');
  }
});

test('routing: the selected provider, and only it, receives the email', () => {
  const wf = aiWorkflow();
  const g = runPrepare(wf, { enabled: true, provider: 'gemini' }, SECRET_EMAIL)[0].json;
  assert.equal(route(wf, g), AI_HTTP.gemini);
  assert.match(JSON.stringify(g.request), /Secret body/);
  const o = runPrepare(wf, { enabled: true, provider: 'openai' }, SECRET_EMAIL)[0].json;
  assert.equal(route(wf, o), AI_HTTP.openai);
  const d = runPrepare(wf, { enabled: true }, SECRET_EMAIL)[0].json;
  assert.equal(route(wf, d), AI_HTTP.gemini, 'default provider is Gemini');
});

test('routing: an invalid provider stops the workflow before any request (no fallback)', () => {
  const wf = aiWorkflow();
  assert.throws(() => runPrepare(wf, { enabled: true, provider: 'claude' }, SECRET_EMAIL), /AI provider must be "gemini" or "openai"/);
  // Even a hand-crafted item with an unknown provider reaches no HTTP node.
  assert.equal(route(wf, { skip: false, request: {}, provider: 'claude' }), null);
});

test('reliability: provider calls have bounded retries and never fail the batch', () => {
  const wf = aiWorkflow();
  for (const name of Object.values(AI_HTTP)) {
    const n = wf.nodes.find((x) => x.name === name);
    assert.equal(n.retryOnFail, true);
    assert.equal(n.maxTries, 3);
    assert.equal(n.waitBetweenTries, 5000);
    assert.equal(n.onError, 'continueRegularOutput', 'a failed call becomes a snippet fallback, not a lost email');
    assert.equal(n.parameters.options.timeout, 60000);
  }
  assert.deepEqual(inputsOf(wf, 'Validate summaries').map((x) => x[0]).sort(), Object.values(AI_HTTP).sort());
});

test('provider switching needs no workflow change: one export serves both providers', () => {
  const before = JSON.stringify(aiWorkflow());
  const wf = aiWorkflow();
  runPrepare(wf, { enabled: true, provider: 'gemini' }, SECRET_EMAIL);
  runPrepare(wf, { enabled: true, provider: 'openai' }, SECRET_EMAIL);
  assert.equal(JSON.stringify(aiWorkflow()), before);
  const nonCode = wf.nodes.filter((n) => n.type !== 'n8n-nodes-base.code' && n.type !== 'n8n-nodes-base.stickyNote');
  assert.ok(!/gemini-\d|gpt-\d/.test(JSON.stringify(nonCode)), 'no model id hardcoded in node settings: models come from config');
});

test('Drive scope: whole My Drive at every depth, Shared Drives excluded, no folder filter', () => {
  const params = (wfId, nodeName) => {
    const wf = workflows.find((w) => w.json.id === wfId).json;
    const node = wf.nodes.find((n) => n.name === nodeName);
    return Object.fromEntries(node.parameters.queryParameters.parameters.map((p) => [p.name, p.value]));
  };
  const changes = params(WORKFLOW_IDS.drive, 'Fetch Drive changes');
  assert.equal(changes.includeItemsFromAllDrives, 'false', 'Shared Drives are not monitored');
  assert.equal(changes.spaces, 'drive');
  assert.equal(changes.includeRemoved, 'true');
  assert.equal(changes.driveId, undefined);
  const list = params(WORKFLOW_IDS.sync, 'List all files');
  assert.equal(list.corpora, 'user');
  assert.equal(list.includeItemsFromAllDrives, 'false');
  assert.equal(list.q, undefined, 'no parent/folder filter: nested folders at any depth are included');
});
