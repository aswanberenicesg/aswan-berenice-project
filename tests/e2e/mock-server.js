'use strict';
/**
 * Local stand-in for the Gmail API, Google Drive API, Gemini API, OpenAI API and Telegram Bot API, used only by
 * the end-to-end test. It implements the request/response shapes the workflows rely on (including
 * pagination, history expiry, change tokens and error modes) and records everything it receives.
 * It is NOT proof that the real Google/OpenAI/Telegram integrations work; see reports/test-report.md.
 */
const http = require('http');
const { URL } = require('url');

const PORT = Number(process.env.PORT || 8080);
const TOKEN = process.env.E2E_GOOGLE_TOKEN || 'e2e-google-token';
const PAGE = 2; // small page size to exercise pagination

let S;
function reset() {
  S = {
    gmail: { historyId: 1000, history: [], messages: {}, expiredBefore: 0, mode: 'ok' },
    drive: { changes: [], files: {}, mode: 'ok' },
    openai: { mode: 'ok', calls: 0, bodies: [] },
    gemini: { mode: 'ok', calls: 0, bodies: [], paths: [] },
    telegram: { sent: [], answered: [], webhook: null, mode: 'ok', failNext: 0, nextId: 1 },
    requests: [],
  };
  S.drive.files.root = { id: 'root', name: 'My Drive', mimeType: 'application/vnd.google-apps.folder' };
}
reset();

function send(res, code, body) {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve) => {
    let d = '';
    req.on('data', (c) => { d += c; });
    req.on('end', () => {
      if (!d) return resolve({});
      try { resolve(JSON.parse(d)); } catch (e) {
        const o = {};
        for (const [k, v] of new URLSearchParams(d)) o[k] = v;
        resolve(o);
      }
    });
  });
}

function googleAuthOk(req) {
  return req.headers.authorization === `Bearer ${TOKEN}`;
}

// ------------------------------------------------------------------ Gmail
function gmail(req, res, url, path) {
  const g = S.gmail;
  // A 401 makes n8n refresh the OAuth token against the real Google endpoint, which the test cannot
  // reach, so access revocation is simulated with Google's 403 "insufficient scopes" response instead.
  if (g.mode === 'scope_revoked') return send(res, 403, { error: { code: 403, message: 'Request had insufficient authentication scopes.', status: 'PERMISSION_DENIED', details: [{ reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' }] } });
  if (g.mode === 'auth_error') return send(res, 401, { error: { code: 401, message: 'Request had invalid authentication credentials.', status: 'UNAUTHENTICATED' } });
  if (path === '/gmail/v1/users/me/profile') {
    return send(res, 200, { emailAddress: 'owner@example.com', historyId: String(g.historyId), messagesTotal: Object.keys(g.messages).length });
  }
  if (path === '/gmail/v1/users/me/history') {
    const start = Number(url.searchParams.get('startHistoryId'));
    if (!start || start < g.expiredBefore) return send(res, 404, { error: { code: 404, message: 'Requested entity was not found.', status: 'NOT_FOUND' } });
    const entries = g.history.filter((h) => h.id > start);
    const offset = Number(url.searchParams.get('pageToken') || 0);
    const page = entries.slice(offset, offset + PAGE);
    const body = { historyId: String(g.historyId) };
    if (page.length) body.history = page.map((h) => ({ id: String(h.id), messagesAdded: [{ message: { id: h.messageId, threadId: h.messageId, labelIds: g.messages[h.messageId].labelIds } }] }));
    if (offset + PAGE < entries.length) body.nextPageToken = String(offset + PAGE);
    return send(res, 200, body);
  }
  if (path === '/gmail/v1/users/me/messages') {
    const q = url.searchParams.get('q') || '';
    const after = Number((q.match(/after:(\d+)/) || [])[1] || 0) * 1000;
    const ids = Object.values(g.messages)
      .filter((m) => Number(m.internalDate) > after && !m.labelIds.includes('SENT') && !m.labelIds.includes('DRAFT'))
      .sort((a, b) => Number(b.internalDate) - Number(a.internalDate))
      .map((m) => ({ id: m.id, threadId: m.threadId }));
    const offset = Number(url.searchParams.get('pageToken') || 0);
    const body = { messages: ids.slice(offset, offset + PAGE), resultSizeEstimate: ids.length };
    if (offset + PAGE < ids.length) body.nextPageToken = String(offset + PAGE);
    return send(res, 200, body);
  }
  const m = path.match(/^\/gmail\/v1\/users\/me\/messages\/([^/]+)$/);
  if (m) {
    const msg = g.messages[decodeURIComponent(m[1])];
    if (!msg) return send(res, 404, { error: { code: 404, message: 'Requested entity was not found.' } });
    return send(res, 200, msg);
  }
  return send(res, 404, { error: { message: `unknown gmail path ${path}` } });
}

// ------------------------------------------------------------------ Drive
function driveApi(req, res, url, path) {
  const d = S.drive;
  if (d.mode === 'auth_error') return send(res, 401, { error: { code: 401, message: 'Invalid Credentials' } });
  if (path === '/drive/v3/changes/startPageToken') return send(res, 200, { startPageToken: String(d.changes.length + 1) });
  if (path === '/drive/v3/files/root') return send(res, 200, { id: 'root', name: 'My Drive' });
  if (path === '/drive/v3/files') {
    const all = Object.values(d.files).filter((f) => f.id !== 'root');
    const offset = Number(url.searchParams.get('pageToken') || 0);
    const body = { files: all.slice(offset, offset + PAGE) };
    if (offset + PAGE < all.length) body.nextPageToken = String(offset + PAGE);
    return send(res, 200, body);
  }
  if (path === '/drive/v3/changes') {
    const token = Number(url.searchParams.get('pageToken'));
    if (!token || token > d.changes.length + 1) return send(res, 400, { error: { code: 400, message: 'Invalid Value', errors: [{ location: 'pageToken', reason: 'invalid' }] } });
    const from = token - 1;
    const page = d.changes.slice(from, from + PAGE);
    const body = { changes: page };
    if (from + PAGE < d.changes.length) body.nextPageToken = String(from + PAGE + 1);
    else body.newStartPageToken = String(d.changes.length + 1);
    return send(res, 200, body);
  }
  return send(res, 404, { error: { message: `unknown drive path ${path}` } });
}

// ------------------------------------------------------------------ AI providers
// Both providers return the same deterministic summary for the same email, so tests can switch
// providers without changing expectations.
function fakeSummary(user) {
  const subject = (user.match(/Subject: (.*)/) || [])[1] || '';
  const deadline = /before|قبل/i.test(user);
  return {
    main_topic: `موضوع: ${subject}`,
    summary: `ملخص آلي للرسالة بعنوان «${subject}».`,
    important_info: [],
    required_actions: deadline ? ['مراجعة الطلب والرد عليه'] : [],
    deadlines: deadline ? [{ description: 'الموعد المذكور في الرسالة', date: 'الخميس' }] : [],
    important_dates: [],
    response_requests: deadline ? ['الرد بالموافقة'] : [],
    requires_response: deadline,
    importance: deadline ? 'high' : 'normal',
  };
}
const QUOTA_MSG = 'You exceeded your current quota, please check your plan and billing details.';
function keep(list, body) { list.push(JSON.stringify(body)); if (list.length > 50) list.shift(); }

function openai(req, res, body) {
  const o = S.openai;
  o.calls++;
  keep(o.bodies, body);
  if (req.headers.authorization !== 'Bearer sk-e2e-test' || o.mode === 'auth') return send(res, 401, { error: { code: 'invalid_api_key', type: 'invalid_request_error', message: 'Incorrect API key provided' } });
  if (o.mode === 'fail') return send(res, 503, { error: { type: 'server_error', message: 'overloaded' } });
  if (o.mode === 'rate_limit') return send(res, 429, { error: { code: 'rate_limit_exceeded', type: 'requests', message: 'Rate limit reached for requests' } });
  if (o.mode === 'quota') return send(res, 429, { error: { code: 'insufficient_quota', type: 'insufficient_quota', message: QUOTA_MSG } });
  if (!body.response_format || body.response_format.type !== 'json_schema') return send(res, 400, { error: { message: 'schema required' } });
  if (body.max_tokens !== undefined || body.temperature !== undefined) return send(res, 400, { error: { message: 'unsupported parameter for this model' } });
  const choice = (content) => send(res, 200, { id: 'cmpl-e2e', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] });
  if (o.mode === 'invalid') return choice('{not json');
  if (o.mode === 'empty') return send(res, 200, { id: 'cmpl-e2e', object: 'chat.completion', choices: [] });
  const user = (body.messages || []).find((m) => m.role === 'user').content;
  return choice(JSON.stringify(fakeSummary(user)));
}

function gemini(req, res, path, body) {
  const g = S.gemini;
  g.calls++;
  keep(g.bodies, body);
  g.paths.push(path);
  const err = (code, status, message, reason) => send(res, code, { error: { code, message, status, details: reason ? [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason }] : [] } });
  if (!/^\/v1beta\/models\/[A-Za-z0-9._-]+:generateContent$/.test(path)) return err(404, 'NOT_FOUND', 'model not found');
  if (req.headers['x-goog-api-key'] !== 'gemini-e2e-test-key' || g.mode === 'auth') return err(400, 'INVALID_ARGUMENT', 'API key not valid. Please pass a valid API key.', 'API_KEY_INVALID');
  if (g.mode === 'fail') return err(503, 'UNAVAILABLE', 'The model is overloaded. Please try again later.');
  if (g.mode === 'rate_limit') return err(429, 'RESOURCE_EXHAUSTED', 'Resource has been exhausted (e.g. check quota).');
  if (g.mode === 'quota') return err(429, 'RESOURCE_EXHAUSTED', QUOTA_MSG);
  if (!body.generationConfig || body.generationConfig.responseMimeType !== 'application/json') return err(400, 'INVALID_ARGUMENT', 'JSON output required');
  const reply = (text) => send(res, 200, { candidates: [{ index: 0, finishReason: 'STOP', content: { role: 'model', parts: [{ text }] } }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } });
  if (g.mode === 'invalid') return reply('{not json');
  if (g.mode === 'empty') return send(res, 200, { candidates: [] });
  const user = body.contents[0].parts[0].text;
  return reply(JSON.stringify(fakeSummary(user)));
}

// ------------------------------------------------------------------ Telegram
function telegram(req, res, path, body) {
  const t = S.telegram;
  const m = path.match(/^\/bot([^/]+)\/(\w+)$/);
  if (!m) return send(res, 404, { ok: false, description: 'Not Found' });
  const method = m[2];
  if (method === 'getMe') return send(res, 200, { ok: true, result: { id: 1, is_bot: true, first_name: 'Aswan', username: 'aswan_e2e_bot' } });
  if (method === 'setWebhook') { t.webhook = body; return send(res, 200, { ok: true, result: true }); }
  if (method === 'deleteWebhook') { return send(res, 200, { ok: true, result: true }); }
  if (method === 'getWebhookInfo') return send(res, 200, { ok: true, result: { url: t.webhook ? t.webhook.url : '' } });
  if (method === 'answerCallbackQuery') { t.answered.push(body); return send(res, 200, { ok: true, result: true }); }
  if (method === 'sendMessage') {
    if (t.failNext > 0) { t.failNext--; return send(res, 502, { ok: false, error_code: 502, description: 'Bad Gateway' }); }
    const msg = { message_id: t.nextId++, chat: { id: Number(body.chat_id), type: 'private' }, date: Math.floor(Date.now() / 1000), text: body.text };
    t.sent.push({ chat_id: String(body.chat_id), text: body.text, parse_mode: body.parse_mode, reply_markup: body.reply_markup, at: Date.now() });
    return send(res, 200, { ok: true, result: msg });
  }
  return send(res, 200, { ok: true, result: true });
}

// ------------------------------------------------------------------ control API (test driver)
async function control(req, res, path, body) {
  if (path === '/__control/reset') { reset(); return send(res, 200, { ok: true }); }
  if (path === '/__control/state') return send(res, 200, S);
  if (path === '/__control/gmail/add') {
    const g = S.gmail;
    for (const msg of body.messages || []) {
      g.messages[msg.id] = msg;
      g.historyId += 1;
      if (!body.silent) g.history.push({ id: g.historyId, messageId: msg.id });
      if (body.duplicateHistory) { g.historyId += 1; g.history.push({ id: g.historyId, messageId: msg.id }); }
    }
    return send(res, 200, { historyId: g.historyId });
  }
  if (path === '/__control/gmail/expire') { S.gmail.expiredBefore = S.gmail.historyId + 1; return send(res, 200, { ok: true }); }
  if (path === '/__control/gmail/mode') { S.gmail.mode = body.mode; return send(res, 200, { ok: true }); }
  if (path === '/__control/drive/seed') { for (const f of body.files) S.drive.files[f.id] = f; return send(res, 200, { ok: true }); }
  if (path === '/__control/drive/change') {
    for (const c of body.changes) {
      if (c.removed) delete S.drive.files[c.fileId];
      else S.drive.files[c.file.id] = c.file;
      S.drive.changes.push(Object.assign({ kind: 'drive#change', changeType: 'file', time: new Date().toISOString() }, c));
    }
    return send(res, 200, { token: S.drive.changes.length + 1 });
  }
  if (path === '/__control/openai/mode') { S.openai.mode = body.mode; return send(res, 200, { ok: true }); }
  if (path === '/__control/gemini/mode') { S.gemini.mode = body.mode; return send(res, 200, { ok: true }); }
  if (path === '/__control/telegram/fail') { S.telegram.failNext = body.count || 1; return send(res, 200, { ok: true }); }
  return send(res, 404, { error: 'unknown control path' });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const path = url.pathname;
  const body = req.method === 'POST' ? await readBody(req) : {};
  if (!path.startsWith('/__control')) S.requests.push({ method: req.method, path, query: url.search });
  try {
    if (path.startsWith('/__control')) return control(req, res, path, body);
    if (path.startsWith('/google/')) {
      if (!googleAuthOk(req)) return send(res, 401, { error: { code: 401, message: 'Request had invalid authentication credentials.' } });
      const p = path.slice('/google'.length);
      if (p.startsWith('/gmail/')) return gmail(req, res, url, p);
      if (p.startsWith('/drive/')) return driveApi(req, res, url, p);
    }
    if (path === '/openai/v1/chat/completions') return openai(req, res, body);
    if (path.startsWith('/gemini/')) return gemini(req, res, decodeURIComponent(path.slice('/gemini'.length)), body);
    if (path.startsWith('/telegram/')) return telegram(req, res, path.slice('/telegram'.length), body);
    if (path === '/health') return send(res, 200, { ok: true });
    return send(res, 404, { error: `no route ${path}` });
  } catch (e) {
    return send(res, 500, { error: e.message });
  }
});
server.keepAliveTimeout = 120000;
server.headersTimeout = 125000;
server.listen(PORT, () => console.log(`mock listening on ${PORT}`));
