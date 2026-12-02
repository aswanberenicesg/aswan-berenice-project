#!/usr/bin/env node
'use strict';
/**
 * Generates the eight n8n workflow exports in n8n/workflows/ from code.
 *
 *   node scripts/build-workflows.js          # write files
 *   node scripts/build-workflows.js --check  # fail if committed files are out of date
 *
 * Business logic lives in src/ (unit tested) and is inlined into Code nodes.
 * No credential secrets are written: nodes reference credentials by fixed id/name only.
 */
const fs = require('fs');
const path = require('path');
const {
  Workflow, codeNode, pgNode, httpNode, ifNode, executeNode, calledTrigger, scheduleNode, telegramSend, stickyNote,
} = require('./lib/wf');
const drive = require('../src/drive/classify');

const OUT = path.join(__dirname, '..', 'n8n', 'workflows');
const CTX = "$('Load context').first().json.ctx";

// ======================================================================= 01 Gmail
function gmailMonitoring() {
  const wf = new Workflow('gmail', '01 - Gmail Monitoring', {
    settings: { saveDataSuccessExecution: 'none', saveDataErrorExecution: 'all' },
  });
  stickyNote(wf, 'About', [
    '## 01 - Gmail Monitoring',
    'Every minute: reads the Gmail History API from the stored historyId, queues new message ids in PostgreSQL',
    '(duplicates ignored, cursor advanced in the same transaction), then processes queued messages:',
    'fetch → parse → AI summary (03) → Telegram (04) → mark notified.',
    'Failures stay queued with exponential backoff; crashed runs are re-claimed after the lease expires.',
    'Expired historyId (HTTP 404) triggers recovery in 08.',
  ].join('\n'), 0, -2, 620, 220);

  scheduleNode(wf, 'Every minute', { field: 'minutes', minutesInterval: 1 });
  wf.add('Run now', 'n8n-nodes-base.manualTrigger', 1, {}, { col: 0, row: 1 });
  pgNode(wf, 'Load context', 'SELECT aswan.run_context($1) AS ctx;', 'gmail_history_id');
  ifNode(wf, 'Initialized?', '={{ !!$json.ctx.cursor }}');
  codeNode(wf, 'Request initial sync', [], "return [{ json: { mode: 'init_gmail' } }];", { row: 2 });
  executeNode(wf, 'Run initial sync (08)', 'sync', { row: 2 });

  httpNode(wf, 'Fetch Gmail history', {
    url: `={{ ${CTX}.cfg.api.gmail_base }}/gmail/v1/users/me/history`,
    auth: 'google',
    query: [
      ['startHistoryId', `={{ ${CTX}.cursor }}`],
      ['historyTypes', 'messageAdded'],
      ['maxResults', '500'],
    ],
    paginateToken: 'pageToken',
    maxPages: 40,
  }, { onError: 'continueErrorOutput' });

  codeNode(wf, 'Extract new message ids', ['gmail/history'], `
const history = __aswan('gmail/history');
const pages = $input.all().map((i) => i.json);
const r = history.extractAddedMessages(pages);
const ctx = ${CTX};
return [{ json: { ids: r.messageIds, history_id: r.historyId || ctx.cursor, source: 'history' } }];
`);
  pgNode(wf, 'Queue messages', 'SELECT aswan.gmail_enqueue($1::jsonb) AS r;', '={{ JSON.stringify($json) }}');
  pgNode(wf, 'Claim batch', 'SELECT aswan.gmail_claim($1::int, 10) AS r;',
    `={{ (${CTX}.cfg.gmail || {}).batch_size || 20 }}`);
  codeNode(wf, 'Split claimed', [], `
const rows = $input.first().json.r || [];
return rows.map((r) => ({ json: r }));
`);
  httpNode(wf, 'Get message', {
    url: `={{ ${CTX}.cfg.api.gmail_base }}/gmail/v1/users/me/messages/{{ encodeURIComponent($json.message_id) }}`,
    auth: 'google',
    query: [['format', 'full']],
  }, { onError: 'continueRegularOutput' });
  codeNode(wf, 'Parse messages', ['gmail/parse'], `
const gp = __aswan('gmail/parse');
const ctx = ${CTX};
const gcfg = ctx.cfg.gmail || {};
const claimed = $('Split claimed').all();
const out = [];
$input.all().forEach((item, i) => {
  const c = claimed[i].json;
  const j = item.json || {};
  if (j.error || !j.id) {
    const txt = JSON.stringify(j.error || j);
    if (/\\b404\\b|not found|notFound/i.test(txt)) {
      out.push({ json: { kind: 'skip', message_id: c.message_id, skip_reason: 'deleted_before_processing' } });
    } else {
      out.push({ json: { kind: 'fail', message_id: c.message_id, error: txt.slice(0, 1500) } });
    }
    return;
  }
  try {
    const parsed = gp.parseMessage(j, { bodyMaxChars: gcfg.body_max_chars || 12000, accountIndex: gcfg.account_index || 0 });
    if (!gp.isIncoming(parsed.labelIds, gcfg)) {
      out.push({ json: { kind: 'skip', message_id: c.message_id, skip_reason: 'not_incoming', parsed: Object.assign({}, parsed, { body: undefined }) } });
    } else {
      out.push({ json: { kind: 'notify', message_id: c.message_id, parsed } });
    }
  } catch (e) {
    out.push({ json: { kind: 'fail', message_id: c.message_id, error: 'parse_error: ' + e.message } });
  }
});
return out;
`);
  ifNode(wf, 'Notify?', "={{ $json.kind === 'notify' }}");
  executeNode(wf, 'Summarize with AI (03)', 'ai');
  codeNode(wf, 'Build notifications', ['notifications/format'], `
const fmt = __aswan('notifications/format');
const tz = ${CTX}.cfg.timezone || 'Africa/Cairo';
const parsedById = {};
for (const it of $('Parse messages').all()) if (it.json.kind === 'notify') parsedById[it.json.message_id] = it.json.parsed;
const out = [];
for (const it of $input.all()) {
  const id = it.json.message_id;
  const parsed = parsedById[id];
  if (!parsed) continue;
  const summary = it.json.summary || {};
  out.push({ json: {
    dedupe_key: 'gmail:' + id, event_type: 'gmail', event_ref: id, details_callback: 'g:' + id,
    text: fmt.gmailNotification(parsed, summary, { tz }),
    message_id: id, summary,
  } });
}
return out;
`);
  executeNode(wf, 'Send to Telegram (04)', 'dispatcher');
  pgNode(wf, 'Delivery status', 'SELECT aswan.delivery_status($1::jsonb) AS r;',
    "={{ JSON.stringify({ keys: $('Build notifications').all().map((i) => i.json.dedupe_key) }) }}",
    { executeOnce: true });
  codeNode(wf, 'Prepare results', [], `
const status = $input.first().json.r || {};
const parsedById = {};
for (const it of $('Parse messages').all()) if (it.json.kind === 'notify') parsedById[it.json.message_id] = it.json.parsed;
const results = $('Build notifications').all().map((it) => {
  const n = it.json;
  const s = status[n.dedupe_key] || {};
  const data = Object.assign({}, parsedById[n.message_id] || {});
  delete data.body; // never store email bodies
  if (s.status === 'sent') return { message_id: n.message_id, status: 'notified', data, summary: n.summary };
  return { message_id: n.message_id, status: 'failed', error: 'telegram: ' + (s.error || s.status || 'not delivered'), data, summary: n.summary };
});
return [{ json: { results } }];
`);
  pgNode(wf, 'Save results', 'SELECT aswan.gmail_complete($1::jsonb) AS r;', '={{ JSON.stringify($json) }}');

  codeNode(wf, 'Prepare skipped/failed', [], `
const results = $input.all().map((it) => {
  const j = it.json;
  const data = j.parsed ? Object.assign({}, j.parsed) : {};
  delete data.body;
  return j.kind === 'skip'
    ? { message_id: j.message_id, status: 'skipped', skip_reason: j.skip_reason, data }
    : { message_id: j.message_id, status: 'failed', error: j.error || 'unknown' };
});
return [{ json: { results } }];
`, { row: 1 });
  pgNode(wf, 'Save skipped/failed', 'SELECT aswan.gmail_complete($1::jsonb) AS r;', '={{ JSON.stringify($json) }}', { row: 1 });

  // History error handling
  codeNode(wf, 'Describe history error', ['gmail/history'], `
const history = __aswan('gmail/history');
const j = $input.first().json || {};
const txt = JSON.stringify(j.error || j);
const m = txt.match(/\\b(4\\d\\d|5\\d\\d)\\b/);
const kind = history.classifyHistoryError(m ? Number(m[1]) : 0, txt);
return [{ json: { kind, expired: kind === 'history_expired', message: 'Gmail history request failed (' + kind + '): ' + txt.slice(0, 600), mode: 'recover_gmail' } }];
`, { row: 3 });
  ifNode(wf, 'History expired?', '={{ $json.expired }}', { row: 3 });
  executeNode(wf, 'Recover Gmail (08)', 'sync', { row: 3 });
  pgNode(wf, 'Record cursor error', "SELECT aswan.cursor_error('gmail_history_id', $1);", '={{ $json.message }}', { row: 4 });
  codeNode(wf, 'Fail run', [], `
throw new Error($('Describe history error').first().json.message);
`, { row: 4 });

  wf.chain('Every minute', 'Load context', 'Initialized?');
  wf.connect('Run now', 'Load context');
  wf.connect('Initialized?', 'Fetch Gmail history', 0);
  wf.connect('Initialized?', 'Request initial sync', 1);
  wf.connect('Request initial sync', 'Run initial sync (08)');
  wf.connect('Fetch Gmail history', 'Extract new message ids', 0);
  wf.connect('Fetch Gmail history', 'Describe history error', 1);
  wf.chain('Extract new message ids', 'Queue messages', 'Claim batch', 'Split claimed', 'Get message', 'Parse messages', 'Notify?');
  wf.connect('Notify?', 'Summarize with AI (03)', 0);
  wf.connect('Notify?', 'Prepare skipped/failed', 1);
  wf.chain('Summarize with AI (03)', 'Build notifications', 'Send to Telegram (04)', 'Delivery status', 'Prepare results', 'Save results');
  wf.connect('Prepare skipped/failed', 'Save skipped/failed');
  wf.connect('Describe history error', 'History expired?');
  wf.connect('History expired?', 'Recover Gmail (08)', 0);
  wf.connect('History expired?', 'Record cursor error', 1);
  wf.connect('Record cursor error', 'Fail run');
  return wf;
}

// ======================================================================= 02 Drive
function driveMonitoring() {
  const wf = new Workflow('drive', '02 - Google Drive Monitoring', {
    settings: { saveDataSuccessExecution: 'none', saveDataErrorExecution: 'all' },
  });
  stickyNote(wf, 'About', [
    '## 02 - Google Drive Monitoring',
    'Every minute: reads the Drive Changes API from the stored page token (all pages), compares each change',
    'with the stored file snapshot to classify it (created / modified / renamed / moved / trashed / restored /',
    'deleted / shared / permissions changed), stores events + snapshots + new token atomically, then notifies',
    'pending events through 04. More than drive.burst_threshold events at once are sent as one summary message.',
    'Invalid page token triggers a recovery sync (08). See docs/limitations.md for Drive API limits.',
  ].join('\n'), 0, -2, 640, 220);

  scheduleNode(wf, 'Every minute', { field: 'minutes', minutesInterval: 1 });
  wf.add('Run now', 'n8n-nodes-base.manualTrigger', 1, {}, { col: 0, row: 1 });
  pgNode(wf, 'Load context', 'SELECT aswan.run_context($1) AS ctx;', 'drive_page_token');
  ifNode(wf, 'Initialized?', '={{ !!$json.ctx.cursor }}');
  codeNode(wf, 'Request initial sync', [], "return [{ json: { mode: 'init_drive' } }];", { row: 2 });
  executeNode(wf, 'Run initial sync (08)', 'sync', { row: 2 });

  httpNode(wf, 'Fetch Drive changes', {
    url: `={{ ${CTX}.cfg.api.drive_base }}/drive/v3/changes`,
    auth: 'google',
    query: [
      ['pageToken', `={{ ${CTX}.cursor }}`],
      ['pageSize', '1000'],
      ['includeRemoved', 'true'],
      ['restrictToMyDrive', 'false'],
      ['spaces', 'drive'],
      ['supportsAllDrives', 'true'],
      ['includeItemsFromAllDrives', 'false'],
      ['fields', drive.CHANGE_FIELDS],
    ],
    paginateToken: 'pageToken',
    maxPages: 50,
  }, { onError: 'continueErrorOutput' });

  codeNode(wf, 'Collect changes', ['drive/classify'], `
const d = __aswan('drive/classify');
const pages = $input.all().map((i) => i.json);
const changes = [];
let newToken = null;
for (const p of pages) {
  for (const c of p.changes || []) {
    const n = d.normalizeChange(c);
    if (n) changes.push(n);
  }
  if (p.newStartPageToken) newToken = p.newStartPageToken;
}
const fileIds = Array.from(new Set(changes.map((c) => c.file_id)));
return [{ json: { changes, file_ids: fileIds, new_token: newToken } }];
`);
  pgNode(wf, 'Load snapshots', 'SELECT aswan.drive_snapshots($1::jsonb) AS r;',
    '={{ JSON.stringify({ file_ids: $json.file_ids }) }}');
  codeNode(wf, 'Classify changes', ['drive/classify'], `
const d = __aswan('drive/classify');
const input = $('Collect changes').first().json;
const s = $input.first().json.r || {};
const r = d.classifyBatch(input.changes, s.snapshots || {}, { baselineAt: s.baseline_at, rootId: s.root_id, source: 'changes' });
return [{ json: {
  events: r.events, snapshots: r.snapshots, tombstones: r.tombstones,
  cursor: input.new_token || null, mark_success: true,
} }];
`);
  pgNode(wf, 'Record events', 'SELECT aswan.drive_record($1::jsonb) AS r;', '={{ JSON.stringify($json) }}');
  pgNode(wf, 'Claim events', 'SELECT aswan.drive_claim($1::int, 10) AS r;',
    `={{ (${CTX}.cfg.drive || {}).batch_size || 30 }}`);
  codeNode(wf, 'Build notifications', ['notifications/format'], `
const fmt = __aswan('notifications/format');
const cfg = ${CTX}.cfg;
const tz = cfg.timezone || 'Africa/Cairo';
const events = $input.first().json.r || [];
if (!events.length) return [];
const burst = (cfg.drive || {}).burst_threshold || 15;
if (events.length > burst) {
  const ids = events.map((e) => e.id);
  return [{ json: {
    dedupe_key: 'drive-burst:' + Math.min(...ids) + '-' + Math.max(...ids) + ':' + events.length,
    event_type: 'drive_burst', event_ref: String(ids[0]), details_callback: '',
    text: fmt.driveBurstNotification(events, { tz }), event_ids: ids,
  } }];
}
return events.map((e) => ({ json: {
  dedupe_key: e.event_key, event_type: 'drive', event_ref: String(e.id), details_callback: 'd:' + e.id,
  text: fmt.driveNotification(e, { tz }), event_ids: [e.id],
} }));
`);
  executeNode(wf, 'Send to Telegram (04)', 'dispatcher');
  pgNode(wf, 'Delivery status', 'SELECT aswan.delivery_status($1::jsonb) AS r;',
    "={{ JSON.stringify({ keys: $('Build notifications').all().map((i) => i.json.dedupe_key) }) }}",
    { executeOnce: true });
  codeNode(wf, 'Prepare results', [], `
const status = $input.first().json.r || {};
const results = [];
for (const it of $('Build notifications').all()) {
  const s = status[it.json.dedupe_key] || {};
  for (const id of it.json.event_ids) {
    results.push(s.status === 'sent'
      ? { id, status: 'notified' }
      : { id, status: 'failed', error: 'telegram: ' + (s.error || s.status || 'not delivered') });
  }
}
return [{ json: { results } }];
`);
  pgNode(wf, 'Save results', 'SELECT aswan.drive_complete($1::jsonb) AS r;', '={{ JSON.stringify($json) }}');

  codeNode(wf, 'Describe changes error', [], `
const j = $input.first().json || {};
const txt = JSON.stringify(j.error || j);
const tokenInvalid = /pageToken|page token|\\b410\\b/i.test(txt) || (/\\b(400|404)\\b/.test(txt) && /token/i.test(txt));
return [{ json: { token_invalid: tokenInvalid, mode: 'recover_drive', message: 'Drive changes request failed: ' + txt.slice(0, 600) } }];
`, { row: 3 });
  ifNode(wf, 'Token invalid?', '={{ $json.token_invalid }}', { row: 3 });
  executeNode(wf, 'Recover Drive (08)', 'sync', { row: 3 });
  pgNode(wf, 'Record cursor error', "SELECT aswan.cursor_error('drive_page_token', $1);", '={{ $json.message }}', { row: 4 });
  codeNode(wf, 'Fail run', [], `
throw new Error($('Describe changes error').first().json.message);
`, { row: 4 });

  wf.chain('Every minute', 'Load context', 'Initialized?');
  wf.connect('Run now', 'Load context');
  wf.connect('Initialized?', 'Fetch Drive changes', 0);
  wf.connect('Initialized?', 'Request initial sync', 1);
  wf.connect('Request initial sync', 'Run initial sync (08)');
  wf.connect('Fetch Drive changes', 'Collect changes', 0);
  wf.connect('Fetch Drive changes', 'Describe changes error', 1);
  wf.chain('Collect changes', 'Load snapshots', 'Classify changes', 'Record events', 'Claim events', 'Build notifications',
    'Send to Telegram (04)', 'Delivery status', 'Prepare results', 'Save results');
  wf.connect('Describe changes error', 'Token invalid?');
  wf.connect('Token invalid?', 'Recover Drive (08)', 0);
  wf.connect('Token invalid?', 'Record cursor error', 1);
  wf.connect('Record cursor error', 'Fail run');
  return wf;
}

// ======================================================================= 03 AI
function aiSummarization() {
  const wf = new Workflow('ai', '03 - AI Email Summarization', {
    // Never store execution data for this workflow: it carries email text on its way to the provider.
    settings: { saveDataSuccessExecution: 'none', saveDataErrorExecution: 'none' },
  });
  stickyNote(wf, 'About', [
    '## 03 - AI Email Summarization',
    'Called by 01 with parsed emails. AI is OFF unless ai.enabled is exactly true.',
    'ai.provider selects ONE provider (gemini or openai). Each email goes to that provider only:',
    'there is no automatic fallback to the other provider. Prompt, schema, validation and error',
    'handling are provider-independent (src/ai/summarize.js); src/ai/providers/* adapt the wire format.',
    "On any failure (after 3 tries) the notification uses Gmail's short snippet instead.",
    'Returns exactly one item per input: { message_id, summary }. No execution data is saved.',
  ].join('\n'), 0, -2, 720, 240);

  calledTrigger(wf, 'When called by 01');
  pgNode(wf, 'Load AI config', 'SELECT aswan.get_config() AS cfg;', null, { executeOnce: true });
  codeNode(wf, 'Prepare requests', ['ai/summarize'], `
const ai = __aswan('ai/summarize');
const cfg = $('Load AI config').first().json.cfg;
const aicfg = cfg.ai || {};
// AI is opt-in: ai.prepare() returns skip=true (no request, snippet only) unless ai.enabled === true.
// An invalid provider or model throws here, before anything is sent (no silent fallback).
return $('When called by 01').all().map((it) => ({ json: Object.assign({ message_id: it.json.message_id }, ai.prepare(it.json.parsed, aicfg)) }));
`);
  ifNode(wf, 'AI enabled?', '={{ $json.skip === false && !!$json.request }}');
  ifNode(wf, 'Provider is Gemini?', "={{ $json.provider === 'gemini' }}", { row: 0 });
  ifNode(wf, 'Provider is OpenAI?', "={{ $json.provider === 'openai' }}", { row: 1 });
  httpNode(wf, 'Gemini generateContent', {
    method: 'POST',
    url: "={{ $('Load AI config').first().json.cfg.api.gemini_base + $json.path }}",
    auth: 'gemini',
    version: 4.5,
    jsonBody: '={{ JSON.stringify($json.request) }}',
    timeout: 60000,
  }, { onError: 'continueRegularOutput', maxTries: 3, waitBetweenTries: 5000 });
  httpNode(wf, 'OpenAI chat completion', {
    method: 'POST',
    url: "={{ $('Load AI config').first().json.cfg.api.openai_base + $json.path }}",
    auth: 'openai',
    version: 4.5,
    jsonBody: '={{ JSON.stringify($json.request) }}',
    timeout: 60000,
  }, { onError: 'continueRegularOutput', maxTries: 3, waitBetweenTries: 5000, row: 1 });
  codeNode(wf, 'Validate summaries', ['ai/summarize'], `
const ai = __aswan('ai/summarize');
return $input.all().map((it, i) => {
  const src = $('Prepare requests').itemMatching(i).json;
  const j = it.json || {};
  const r = ai.interpret(src.provider, j.error ? { error: j.error, details: j.details } : { body: j });
  const summary = r.ok ? Object.assign({ ai_status: 'ok', ai_provider: src.provider }, r.summary)
    : Object.assign(ai.fallbackSummary(src.parsed || {}, r.error), { ai_provider: src.provider });
  return { json: { message_id: src.message_id, summary } };
});
`);
  codeNode(wf, 'Fallback summaries', ['ai/summarize'], `
const ai = __aswan('ai/summarize');
return $input.all().map((it) => ({ json: { message_id: it.json.message_id, summary: ai.fallbackSummary(it.json.parsed || {}, 'disabled') } }));
`, { row: 2 });

  wf.chain('When called by 01', 'Load AI config', 'Prepare requests', 'AI enabled?');
  wf.connect('AI enabled?', 'Provider is Gemini?', 0);
  wf.connect('AI enabled?', 'Fallback summaries', 1);
  wf.connect('Provider is Gemini?', 'Gemini generateContent', 0);
  wf.connect('Provider is Gemini?', 'Provider is OpenAI?', 1);
  wf.connect('Provider is OpenAI?', 'OpenAI chat completion', 0);
  wf.connect('Gemini generateContent', 'Validate summaries');
  wf.connect('OpenAI chat completion', 'Validate summaries');
  return wf;
}

// ======================================================================= 04 Dispatcher
function dispatcher() {
  const wf = new Workflow('dispatcher', '04 - Telegram Notification Dispatcher', {
    settings: { saveDataSuccessExecution: 'none', saveDataErrorExecution: 'all' },
  });
  stickyNote(wf, 'About', [
    '## 04 - Telegram Notification Dispatcher',
    'Single exit point for all notifications. Input items: { dedupe_key, event_type, event_ref, text, details_callback }.',
    'Each dedupe_key is recorded in notification_deliveries before sending: a key already sent is never sent again.',
    'Messages go only to the configured owner chat. Failures are stored and retried by 06 with backoff.',
  ].join('\n'), 0, -2, 620, 200);

  calledTrigger(wf, 'When called');
  codeNode(wf, 'Pack items', [], `
const items = $input.all().map((i) => ({
  dedupe_key: i.json.dedupe_key, event_type: i.json.event_type || 'system', event_ref: i.json.event_ref || null,
  text: i.json.text, details_callback: i.json.details_callback || '',
})).filter((x) => x.dedupe_key && x.text);
return [{ json: { items } }];
`);
  pgNode(wf, 'Begin deliveries', 'SELECT aswan.delivery_begin($1::jsonb) AS r;', '={{ JSON.stringify($json) }}');
  codeNode(wf, 'Select messages to send', [], `
return ($input.first().json.r || []).filter((d) => d.should_send).map((d) => ({ json: d }));
`);
  ifNode(wf, 'Has details button?', "={{ !!$json.details_callback }}");
  telegramSend(wf, 'Send with details button', true);
  telegramSend(wf, 'Send message', false, { row: 1 });
  codeNode(wf, 'Collect send results', ['common/errors'], `
const errors = __aswan('common/errors');
const results = $input.all().map((it, i) => {
  const src = $('Select messages to send').itemMatching(i).json;
  const j = it.json || {};
  const res = j.result || j;
  if (j.error || !res.message_id) {
    return { id: src.id, ok: false, error: errors.redact(JSON.stringify(j.error || j)).slice(0, 1000) };
  }
  return { id: src.id, ok: true, telegram_message_id: res.message_id };
});
return [{ json: { results } }];
`);
  pgNode(wf, 'Finish deliveries', 'SELECT aswan.delivery_finish($1::jsonb) AS r;', '={{ JSON.stringify($json) }}');

  wf.chain('When called', 'Pack items', 'Begin deliveries', 'Select messages to send', 'Has details button?');
  wf.connect('Has details button?', 'Send with details button', 0);
  wf.connect('Has details button?', 'Send message', 1);
  wf.connect('Send with details button', 'Collect send results');
  wf.connect('Send message', 'Collect send results');
  wf.connect('Collect send results', 'Finish deliveries');
  return wf;
}

// ======================================================================= 05 Daily
function dailySummary() {
  const wf = new Workflow('daily', '05 - Daily Summary');
  stickyNote(wf, 'About', [
    '## 05 - Daily Summary',
    'Checks every 15 minutes. Once the configured local time (default 21:00 Africa/Cairo) has passed, builds the',
    "day's statistics and AI-extracted actions and sends them via 04 with dedupe key daily:<date> (sent once per day;",
    'if the server was down at 21:00 it is sent as soon as it is back, the same day).',
  ].join('\n'), 0, -2, 620, 200);
  scheduleNode(wf, 'Every 15 minutes', { field: 'minutes', minutesInterval: 15 });
  wf.add('Run now', 'n8n-nodes-base.manualTrigger', 1, {}, { col: 0, row: 1 });
  pgNode(wf, 'Load config', 'SELECT aswan.get_config() AS cfg;');
  codeNode(wf, 'Is summary due?', ['notifications/system'], `
const sys = __aswan('notifications/system');
const cfg = $input.first().json.cfg;
const ds = cfg.daily_summary || {};
if (ds.enabled === false) return [];
const d = sys.dailyDue(new Date(), { timezone: cfg.timezone, daily_summary_hour: ds.hour, daily_summary_minute: ds.minute });
if (!d.due) return [];
return [{ json: { day: d.day, tz: d.timezone } }];
`);
  pgNode(wf, 'Daily statistics', 'SELECT aswan.daily_stats($1::jsonb) AS r;', '={{ JSON.stringify($json) }}');
  codeNode(wf, 'Build summary', ['notifications/format'], `
const fmt = __aswan('notifications/format');
const s = $input.first().json.r;
if (!s || s.already_sent) return [];
const tz = $('Is summary due?').first().json.tz;
return [{ json: { dedupe_key: 'daily:' + s.day, event_type: 'daily', event_ref: s.day, details_callback: '', text: fmt.dailySummary(s, { tz }) } }];
`);
  executeNode(wf, 'Send to Telegram (04)', 'dispatcher');
  wf.chain('Every 15 minutes', 'Load config', 'Is summary due?', 'Daily statistics', 'Build summary', 'Send to Telegram (04)');
  wf.connect('Run now', 'Load config');
  return wf;
}

// ======================================================================= 06 Errors
function errorMonitoring() {
  const wf = new Workflow('errors', '06 - Error Monitoring and Recovery', { errorWorkflow: false });
  stickyNote(wf, 'About', [
    '## 06 - Error Monitoring and Recovery',
    'Error workflow for 01-05, 07, 08: every failed execution is stored in workflow_errors and the owner gets an',
    'Arabic alert (throttled per error type). Every 5 minutes: health check (stale monitors, stuck queues) and',
    're-dispatch of failed Telegram notifications whose backoff has elapsed.',
    'Gmail messages / Drive events that failed are retried automatically by 01/02 (they stay queued).',
  ].join('\n'), 0, -2, 620, 200);

  wf.add('On workflow error', 'n8n-nodes-base.errorTrigger', 1, {});
  codeNode(wf, 'Describe error', ['common/errors'], `
const errors = __aswan('common/errors');
return [{ json: errors.fromErrorTrigger($input.first().json) }];
`);
  pgNode(wf, 'Log error', 'SELECT aswan.log_error($1::jsonb) AS r, aswan.get_config() AS cfg;', '={{ JSON.stringify($json) }}');
  codeNode(wf, 'Alert needed?', ['notifications/system'], `
const sys = __aswan('notifications/system');
const r = $input.first().json.r || {};
if (!r.should_alert || !r.chat_id) return [];
const e = Object.assign({}, $('Describe error').first().json, { occurrences: r.occurrences });
return [{ json: { chat_id: r.chat_id, text: sys.errorAlert(e, { tz: $input.first().json.cfg.timezone }) } }];
`);
  telegramSend(wf, 'Alert owner', false);

  scheduleNode(wf, 'Every 5 minutes', { field: 'minutes', minutesInterval: 5 }, { row: 2, col: 1 });
  wf.add('Run now', 'n8n-nodes-base.manualTrigger', 1, {}, { row: 3, col: 1 });
  pgNode(wf, 'Health check', 'SELECT aswan.health_check() AS r, aswan.get_config() AS cfg;', null, { row: 2, col: 2 });
  codeNode(wf, 'Health alert needed?', ['notifications/system'], `
const sys = __aswan('notifications/system');
const r = $input.first().json.r || {};
if (!r.should_alert || !r.chat_id) return [];
return [{ json: { chat_id: r.chat_id, text: sys.healthAlert(r.issues || [], { tz: $input.first().json.cfg.timezone }) } }];
`, { row: 2, col: 3 });
  pgNode(wf, 'Failed notifications', 'SELECT aswan.delivery_retry_candidates(20) AS r;', null, { row: 3, col: 2 });
  codeNode(wf, 'Split retries', [], `
return ($input.first().json.r || []).map((d) => ({ json: d }));
`, { row: 3, col: 3 });
  executeNode(wf, 'Re-send via 04', 'dispatcher', { row: 3, col: 4 });

  wf.chain('On workflow error', 'Describe error', 'Log error', 'Alert needed?', 'Alert owner');
  wf.chain('Every 5 minutes', 'Health check', 'Health alert needed?');
  wf.connect('Health alert needed?', 'Alert owner');
  wf.connect('Every 5 minutes', 'Failed notifications');
  wf.connect('Run now', 'Health check');
  wf.connect('Run now', 'Failed notifications');
  wf.chain('Failed notifications', 'Split retries', 'Re-send via 04');
  return wf;
}

// ======================================================================= 07 Commands
function telegramCommands() {
  const wf = new Workflow('commands', '07 - Telegram Commands', {
    settings: { saveDataSuccessExecution: 'none', saveDataErrorExecution: 'all' },
  });
  stickyNote(wf, 'About', [
    '## 07 - Telegram Commands',
    'Webhook trigger (requires the public HTTPS URL). Authorization happens BEFORE any data access: only the',
    'configured owner, in a private chat, can use /start /status /today /gmail /drive /help and the details buttons.',
    'Everyone else gets a generic refusal (rate-limited) and the attempt is logged.',
  ].join('\n'), 0, -2, 620, 200);

  wf.add('Telegram update', 'n8n-nodes-base.telegramTrigger', 1.2, {
    updates: ['message', 'callback_query'],
    additionalFields: { download: false },
  }, { credentials: require('./lib/wf').cred('telegram'), webhookId: require('./lib/wf').uuid('aswan-telegram-webhook') });
  pgNode(wf, 'Load config', 'SELECT aswan.get_config() AS cfg, aswan.owner_chat_id() AS owner;');
  codeNode(wf, 'Route and authorize', ['telegram/router'], `
const router = __aswan('telegram/router');
const update = $('Telegram update').first().json;
const cfg = $input.first().json;
const r = router.route(update, cfg.owner);
if (r.action === 'ignore') return [];
return [{ json: Object.assign(r, { tz: cfg.cfg.timezone || 'Africa/Cairo' }) }];
`);
  ifNode(wf, 'Authorized?', "={{ $json.action !== 'unauthorized' }}");
  pgNode(wf, 'Query data', 'SELECT aswan.bot_query($1::jsonb) AS r;',
    '={{ JSON.stringify({ action: $json.action, ref: $json.ref || null, tz: $json.tz }) }}',
    { onError: 'continueErrorOutput', retryOnFail: false });
  codeNode(wf, 'Render reply', ['telegram/views'], `
const views = __aswan('telegram/views');
const route = $('Route and authorize').first().json;
const data = $input.first().json.r;
return [{ json: { chat_id: route.chat_id, text: views.render(route, data, route.tz), callback_query_id: route.callback_query_id } }];
`);
  telegramSend(wf, 'Reply', false);
  codeNode(wf, 'Button press?', [], `
const id = $('Route and authorize').first().json.callback_query_id;
return id ? [{ json: { callback_query_id: id } }] : [];
`, { row: 1 });
  wf.add('Answer button', 'n8n-nodes-base.telegram', 1.2, {
    resource: 'callback',
    operation: 'answerQuery',
    queryId: '={{ $json.callback_query_id }}',
    additionalFields: {},
  }, { credentials: require('./lib/wf').cred('telegram'), onError: 'continueRegularOutput', row: 1 });

  codeNode(wf, 'Command failed', ['telegram/views', 'common/errors'], `
const views = __aswan('telegram/views');
const errors = __aswan('common/errors');
const route = $('Route and authorize').first().json;
const msg = errors.redact(JSON.stringify($input.first().json.error || $input.first().json)).slice(0, 800);
return [{ json: { chat_id: route.chat_id, text: views.commandError(),
  error: { fingerprint: '07:query:' + route.action, workflow_name: '07 - Telegram Commands', node_name: 'Query data',
           message: msg, service: 'database', severity: 'error', arabic: 'فشل تنفيذ أمر Telegram.' } } }];
`, { row: 2 });
  pgNode(wf, 'Log command error', 'SELECT aswan.log_error($1::jsonb) AS r;', '={{ JSON.stringify($json.error) }}',
    { row: 3, onError: 'continueRegularOutput' });

  pgNode(wf, 'Log unauthorized', 'SELECT aswan.log_unauthorized($1::jsonb) AS r;',
    '={{ JSON.stringify({ user_id: $json.user_id, username: $json.username, text_preview: $json.text_preview }) }}',
    { row: 4 });
  codeNode(wf, 'Reply to stranger?', ['telegram/views'], `
const views = __aswan('telegram/views');
if (!$input.first().json.r.should_reply) return [];
const route = $('Route and authorize').first().json;
return [{ json: { chat_id: route.chat_id, text: views.unauthorized(route) } }];
`, { row: 4 });

  wf.chain('Telegram update', 'Load config', 'Route and authorize', 'Authorized?');
  wf.connect('Authorized?', 'Query data', 0);
  wf.connect('Authorized?', 'Log unauthorized', 1);
  wf.connect('Query data', 'Render reply', 0);
  wf.connect('Query data', 'Command failed', 1);
  wf.connect('Render reply', 'Reply');
  wf.connect('Render reply', 'Button press?');
  wf.connect('Button press?', 'Answer button');
  wf.connect('Command failed', 'Reply');
  wf.connect('Command failed', 'Log command error');
  wf.connect('Log unauthorized', 'Reply to stranger?');
  wf.connect('Reply to stranger?', 'Reply');
  return wf;
}

// ======================================================================= 08 Sync
function initialSync() {
  const wf = new Workflow('sync', '08 - Initial Synchronization and Recovery');
  stickyNote(wf, 'About', [
    '## 08 - Initial Synchronization and Recovery',
    'Modes (input item { mode }):',
    '- init_all / init_gmail / init_drive: first-time baseline. Gmail stores the current historyId (and, if',
    '  gmail.start_from is set, queues mail received since that date). Drive stores a start page token and a',
    '  silent snapshot of all files. No historical notifications are sent.',
    '- recover_gmail: historyId expired → new cursor + queue mail since the last successful run (dedupe prevents repeats).',
    '- recover_drive: page token invalid → new token + reconcile snapshot vs. full listing.',
    '- reconcile (daily 03:30): catch anything missed by 01/02, then purge old data.',
  ].join('\n'), 0, -3, 700, 260);

  wf.add('Run manually', 'n8n-nodes-base.manualTrigger', 1, {});
  codeNode(wf, 'Manual mode', [], "return [{ json: { mode: 'init_all' } }];");
  calledTrigger(wf, 'When called', { row: 1, col: 0 });
  scheduleNode(wf, 'Daily reconciliation 03:30', { field: 'cronExpression', expression: '30 3 * * *' }, { row: 2, col: 0 });
  codeNode(wf, 'Reconcile mode', [], "return [{ json: { mode: 'reconcile' } }];", { row: 2, col: 1 });

  pgNode(wf, 'Load context', "SELECT aswan.run_context('gmail_history_id') AS g, aswan.run_context('drive_page_token') AS d;",
    null, { executeOnce: true, col: 2 });
  codeNode(wf, 'Plan', [], `
const trig = (() => {
  for (const n of ['Manual mode', 'When called', 'Reconcile mode']) {
    try { const it = $(n).first(); if (it && it.json && it.json.mode) return it.json.mode; } catch (e) { /* node did not run */ }
  }
  return 'init_all';
})();
const ctx = $input.first().json;
const g = ctx.g || {};
const d = ctx.d || {};
const cfg = g.cfg || {};
const now = Date.now();
const plan = { mode: trig, do_gmail: false, gmail_since: null, gmail_source: 'backfill', gmail_reset_cursor: true,
               do_drive: false, drive_mode: 'init', purge: false, now: new Date(now).toISOString() };
const startFrom = cfg.gmail && cfg.gmail.start_from ? Date.parse(cfg.gmail.start_from) : NaN;
if ((trig === 'init_all' || trig === 'init_gmail') && !g.cursor) {
  plan.do_gmail = true;
  plan.gmail_since = Number.isNaN(startFrom) ? null : Math.floor(startFrom / 1000);
}
if (trig === 'recover_gmail') {
  plan.do_gmail = true;
  plan.gmail_source = 'recovery';
  const last = g.last_success_at ? Date.parse(g.last_success_at) : now - 86400000;
  plan.gmail_since = Math.floor(last / 1000) - 3600;
}
if (trig === 'reconcile' && g.cursor) {
  plan.do_gmail = true;
  plan.gmail_source = 'reconcile';
  plan.gmail_reset_cursor = false;
  const baseline = g.meta && g.meta.baseline_at ? Date.parse(g.meta.baseline_at) : now;
  plan.gmail_since = Math.floor(Math.max(baseline, now - 2 * 86400000) / 1000);
}
if ((trig === 'init_all' || trig === 'init_drive') && !d.cursor) { plan.do_drive = true; plan.drive_mode = 'init'; }
if (trig === 'recover_drive') { plan.do_drive = true; plan.drive_mode = 'reconcile_reset'; }
if (trig === 'reconcile' && d.cursor) { plan.do_drive = true; plan.drive_mode = 'reconcile'; }
plan.purge = trig === 'reconcile';
plan.api = cfg.api;
return [{ json: plan }];
`, { col: 3 });

  // ---- Gmail branch
  ifNode(wf, 'Gmail sync needed?', '={{ $json.do_gmail }}', { col: 4 });
  httpNode(wf, 'Get Gmail profile', {
    url: "={{ $('Plan').first().json.api.gmail_base }}/gmail/v1/users/me/profile",
    auth: 'google',
  }, { col: 5 });
  ifNode(wf, 'Backfill needed?', "={{ $('Plan').first().json.gmail_since !== null }}", { col: 6 });
  httpNode(wf, 'List messages since', {
    url: "={{ $('Plan').first().json.api.gmail_base }}/gmail/v1/users/me/messages",
    auth: 'google',
    query: [
      ['q', "={{ 'after:' + $('Plan').first().json.gmail_since + ' -in:sent -in:drafts -in:chats' }}"],
      ['maxResults', '500'],
    ],
    paginateToken: 'pageToken',
    maxPages: 20,
  }, { col: 7 });
  codeNode(wf, 'Collect message ids', ['gmail/history'], `
const history = __aswan('gmail/history');
return [{ json: { ids: history.extractListedMessages($input.all().map((i) => i.json)) } }];
`, { col: 8 });
  codeNode(wf, 'No backfill', [], 'return [{ json: { ids: [] } }];', { col: 7, row: 1 });
  codeNode(wf, 'Gmail baseline', [], `
const plan = $('Plan').first().json;
const profile = $('Get Gmail profile').first().json;
const p = { ids: $input.first().json.ids || [], source: plan.gmail_source };
if (plan.gmail_reset_cursor) {
  p.history_id = String(profile.historyId);
  p.meta = plan.gmail_source === 'backfill' ? { baseline_at: plan.now } : { recovered_at: plan.now };
}
return [{ json: p }];
`, { col: 9 });
  pgNode(wf, 'Save Gmail baseline', 'SELECT aswan.gmail_enqueue($1::jsonb) AS r;', '={{ JSON.stringify($json) }}', { col: 10 });

  // ---- Drive branch
  ifNode(wf, 'Drive sync needed?', '={{ $json.do_drive }}', { col: 4, row: 3 });
  httpNode(wf, 'Get start page token', {
    url: "={{ $('Plan').first().json.api.drive_base }}/drive/v3/changes/startPageToken",
    auth: 'google',
    query: [['supportsAllDrives', 'true']],
  }, { col: 5, row: 3 });
  httpNode(wf, 'Get root folder', {
    url: "={{ $('Plan').first().json.api.drive_base }}/drive/v3/files/root",
    auth: 'google',
    query: [['fields', 'id,name']],
  }, { col: 6, row: 3 });
  httpNode(wf, 'List all files', {
    url: "={{ $('Plan').first().json.api.drive_base }}/drive/v3/files",
    auth: 'google',
    query: [
      ['pageSize', '1000'],
      ['spaces', 'drive'],
      ['corpora', 'user'],
      ['supportsAllDrives', 'true'],
      ['includeItemsFromAllDrives', 'false'],
      ['fields', drive.LIST_FIELDS],
    ],
    paginateToken: 'pageToken',
    maxPages: 200,
    timeout: 60000,
  }, { col: 7, row: 3 });
  codeNode(wf, 'Build snapshot', ['drive/classify'], `
const d = __aswan('drive/classify');
const plan = $('Plan').first().json;
const files = [];
for (const page of $input.all()) for (const f of page.json.files || []) files.push(f);
const root = $('Get root folder').first().json;
const token = $('Get start page token').first().json.startPageToken;
return [{ json: {
  drive_mode: plan.drive_mode,
  token, root: { file_id: root.id, name: root.name },
  listing: files,
  files: files.map(d.normalizeFile).filter(Boolean),
  file_ids: files.map((f) => f.id),
  baseline_at: plan.now,
} }];
`, { col: 8, row: 3 });
  ifNode(wf, 'First baseline?', "={{ $json.drive_mode === 'init' }}", { col: 9, row: 3 });
  pgNode(wf, 'Save Drive baseline', 'SELECT aswan.drive_init($1::jsonb) AS r;',
    '={{ JSON.stringify({ token: $json.token, root: $json.root, files: $json.files, baseline_at: $json.baseline_at }) }}',
    { col: 10, row: 3 });
  pgNode(wf, 'Load all snapshots', "SELECT aswan.drive_snapshots(jsonb_build_object('file_ids', aswan.drive_all_ids() || $1::jsonb)) AS r, aswan.drive_all_ids() AS known;",
    '={{ JSON.stringify($json.file_ids) }}', { col: 10, row: 4 });
  codeNode(wf, 'Reconcile with listing', ['drive/classify'], `
const d = __aswan('drive/classify');
const snap = $('Build snapshot').first().json;
const s = $input.first().json.r || {};
const known = $input.first().json.known || [];
const rootId = s.root_id || snap.root.file_id;
const changes = d.reconcileListing(snap.listing, known, { rootId, now: new Date().toISOString() });
const r = d.classifyBatch(changes, s.snapshots || {}, { baselineAt: s.baseline_at, rootId, source: 'reconcile' });
const out = { events: r.events, snapshots: r.snapshots, tombstones: r.tombstones, mark_success: true };
if (snap.drive_mode === 'reconcile_reset') out.cursor = snap.token;
return [{ json: out }];
`, { col: 11, row: 4 });
  pgNode(wf, 'Record reconciliation', 'SELECT aswan.drive_record($1::jsonb) AS r;', '={{ JSON.stringify($json) }}', { col: 12, row: 4 });

  // ---- housekeeping
  ifNode(wf, 'Reconcile run?', '={{ $json.purge }}', { col: 4, row: 6 });
  pgNode(wf, 'Purge old data', 'SELECT aswan.purge_old() AS r;', null, { col: 5, row: 6 });

  wf.connect('Run manually', 'Manual mode');
  wf.connect('Manual mode', 'Load context');
  wf.connect('When called', 'Load context');
  wf.connect('Daily reconciliation 03:30', 'Reconcile mode');
  wf.connect('Reconcile mode', 'Load context');
  wf.connect('Load context', 'Plan');
  wf.connect('Plan', 'Gmail sync needed?');
  wf.connect('Plan', 'Drive sync needed?');
  wf.connect('Plan', 'Reconcile run?');
  wf.connect('Gmail sync needed?', 'Get Gmail profile', 0);
  wf.connect('Get Gmail profile', 'Backfill needed?');
  wf.connect('Backfill needed?', 'List messages since', 0);
  wf.connect('Backfill needed?', 'No backfill', 1);
  wf.connect('List messages since', 'Collect message ids');
  wf.connect('Collect message ids', 'Gmail baseline');
  wf.connect('No backfill', 'Gmail baseline');
  wf.connect('Gmail baseline', 'Save Gmail baseline');
  wf.connect('Drive sync needed?', 'Get start page token', 0);
  wf.chain('Get start page token', 'Get root folder', 'List all files', 'Build snapshot', 'First baseline?');
  wf.connect('First baseline?', 'Save Drive baseline', 0);
  wf.connect('First baseline?', 'Load all snapshots', 1);
  wf.chain('Load all snapshots', 'Reconcile with listing', 'Record reconciliation');
  wf.connect('Reconcile run?', 'Purge old data', 0);
  return wf;
}

const BUILDERS = [gmailMonitoring, driveMonitoring, aiSummarization, dispatcher, dailySummary, errorMonitoring, telegramCommands, initialSync];

function fileName(wf) {
  return `${wf.name.replace(/\s+-\s+/, '-').replace(/[^A-Za-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/-$/, '').toLowerCase()}.json`;
}

function build() {
  return BUILDERS.map((b) => {
    const wf = b();
    return { file: fileName(wf), json: `${JSON.stringify(wf.toJSON(), null, 2)}\n` };
  });
}

if (require.main === module) {
  const check = process.argv.includes('--check');
  const outputs = build();
  let stale = 0;
  if (!check) fs.mkdirSync(OUT, { recursive: true });
  for (const o of outputs) {
    const p = path.join(OUT, o.file);
    if (check) {
      const cur = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
      if (cur !== o.json) { console.error(`out of date: n8n/workflows/${o.file}`); stale++; }
    } else {
      fs.writeFileSync(p, o.json);
      console.log(`wrote n8n/workflows/${o.file}`);
    }
  }
  if (check && stale) { console.error('Run: npm run build:workflows'); process.exit(1); }
  if (check) console.log('workflows up to date');
}

module.exports = { build, BUILDERS };
