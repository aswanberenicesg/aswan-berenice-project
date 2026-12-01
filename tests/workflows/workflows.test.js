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
  'n8n-nodes-base.httpRequest': [4.2],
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
