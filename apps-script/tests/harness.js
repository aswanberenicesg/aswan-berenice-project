'use strict';
/**
 * Test harness: loads the REAL bundle (dist/Code.gs, the file users deploy) into a Node `vm` context with
 * mocks of the Apps Script services it uses (PropertiesService, LockService, CacheService, Utilities,
 * UrlFetchApp, ScriptApp, Gmail and Drive advanced services) plus fake Telegram, Gemini and OpenAI
 * servers behind UrlFetchApp. No real network call is ever made: unknown hosts throw.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

const BUNDLE = path.join(__dirname, '..', 'dist', 'Code.gs');

// Fake credentials are assembled at run time so the repository never contains token-shaped literals.
const FAKE = {
  botToken: ['7000000001', 'AA' + 'T'.repeat(33)].join(':'),
  ownerId: '424242',
  geminiKey: ['AIza', 'FAKE'.repeat(8), 'xyz'].join(''),
  openaiKey: ['sk', 'proj', 'FAKEFAKEFAKEFAKEFAKEFAKE'].join('-'),
};

// ------------------------------------------------------------------------------------------- bytes

function toSigned(buf) {
  return Array.from(buf, (b) => (b > 127 ? b - 256 : b));
}
function toBuffer(bytes) {
  if (typeof bytes === 'string') return Buffer.from(bytes, 'utf8');
  return Buffer.from(bytes.map((b) => (b < 0 ? b + 256 : b)));
}
function b64url(str, encoding) {
  const buf = encoding ? Buffer.from(new TextEncoder().encode(str)) : Buffer.from(str, 'utf8');
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// ------------------------------------------------------------------------------------------- Utilities

const JAVA_TZ_FALLBACK = (tz) => {
  try { new Intl.DateTimeFormat('en', { timeZone: tz }); return tz; } catch (e) { return 'UTC'; }
};

/** Minimal SimpleDateFormat: y, M, d, H, m, s, u, EEE (English short day) and quoted literals. */
function formatDate(date, tz, pattern) {
  const zone = JAVA_TZ_FALLBACK(tz);
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: zone, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric',
    second: 'numeric', weekday: 'short', hourCycle: 'h23',
  }).formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t).value;
  const wd = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }[get('weekday')];
  const v = { y: Number(get('year')), M: Number(get('month')), d: Number(get('day')), H: Number(get('hour')), m: Number(get('minute')), s: Number(get('second')), u: wd, E: get('weekday') };
  let out = '';
  for (let i = 0; i < pattern.length;) {
    const ch = pattern[i];
    if (ch === "'") {
      const j = pattern.indexOf("'", i + 1);
      out += pattern.slice(i + 1, j);
      i = j + 1;
      continue;
    }
    if (v[ch] !== undefined) {
      let n = 0;
      while (pattern[i + n] === ch) n++;
      out += ch === 'E' ? v.E : String(v[ch]).padStart(n, '0');
      i += n;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function makeBlob(data, contentType, name) {
  const buf = toBuffer(data == null ? '' : data);
  return {
    getDataAsString(cs) {
      const label = String(cs || 'utf-8').toLowerCase();
      try { return new TextDecoder(label).decode(buf); } catch (e) { throw new Error('Unsupported charset ' + cs); }
    },
    getBytes() { return toSigned(buf); },
    getContentType() { return contentType || null; },
    getName() { return name || null; },
    _buf: buf,
  };
}

function makeUtilities(world) {
  return {
    formatDate,
    sleep(ms) { world.sleeps.push(ms); world.clock.advance(ms); },
    base64DecodeWebSafe(s) { return toSigned(Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64')); },
    base64Decode(s) { return toSigned(Buffer.from(String(s), 'base64')); },
    base64EncodeWebSafe(bytes) { return toBuffer(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_'); },
    newBlob: makeBlob,
    computeDigest(alg, str) { return toSigned(crypto.createHash('md5').update(String(str), 'utf8').digest()); },
    DigestAlgorithm: { MD5: 'MD5' },
    Charset: { UTF_8: 'UTF-8' },
  };
}

// ------------------------------------------------------------------------------------------- Properties

function makeProperties(world) {
  const store = world.props;
  const check = (k, v) => {
    if (Buffer.byteLength(String(v), 'utf8') > 9 * 1024) throw new Error('Exception: Argument too large: value (' + k + ')');
  };
  const total = () => Object.entries(store).reduce((n, [k, v]) => n + Buffer.byteLength(k + v, 'utf8'), 0);
  const api = {
    getProperty(k) { world.propReads++; return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null; },
    getProperties() { world.propReads++; return Object.assign({}, store); },
    setProperty(k, v) {
      if (world.failWrites && world.failWrites(k)) throw new Error('simulated crash while writing ' + k);
      check(k, v); world.propWrites++; store[k] = String(v);
      if (total() > 500 * 1024) throw new Error('Exception: You have exceeded the property storage quota.');
      return api;
    },
    setProperties(map, deleteAll) {
      for (const k of Object.keys(map)) if (world.failWrites && world.failWrites(k)) throw new Error('simulated crash while writing ' + k);
      for (const [k, v] of Object.entries(map)) check(k, v);
      if (deleteAll) for (const k of Object.keys(store)) delete store[k];
      world.propWrites++;
      Object.assign(store, Object.fromEntries(Object.entries(map).map(([k, v]) => [k, String(v)])));
      if (total() > 500 * 1024) throw new Error('Exception: You have exceeded the property storage quota.');
      return api;
    },
    deleteProperty(k) { world.propWrites++; delete store[k]; return api; },
  };
  return { getScriptProperties: () => api };
}

// ------------------------------------------------------------------------------------------- Gmail

class FakeGmail {
  constructor(world) {
    this.world = world;
    this.historyId = 1000;
    this.minHistoryId = 0;
    this.messages = {};
    this.history = [];
    this.seq = 0;
    this.failNext = [];
    this.calls = { history: 0, get: 0, list: 0, profile: 0 };
  }
  _maybeFail(op) {
    const i = this.failNext.findIndex((f) => f.op === op || f.op === '*');
    if (i !== -1) {
      const f = this.failNext[i];
      if (!f.times || --f.times <= 0) this.failNext.splice(i, 1);
      throw new Error(f.message);
    }
  }
  /** Deliver a message to the mailbox (creates a history record). */
  deliver(msg, labelIds) {
    const id = msg.id || `m${(++this.seq).toString(16).padStart(15, '0')}`;
    const labels = labelIds || ['INBOX', 'UNREAD'];
    this.historyId += 7;
    const full = Object.assign({ id, threadId: id, labelIds: labels, historyId: String(this.historyId), internalDate: String(this.world.clock.now()) }, msg, { id });
    this.messages[id] = full;
    this.history.push({ id: String(this.historyId), messagesAdded: [{ message: { id, threadId: id, labelIds: labels } }] });
    return id;
  }
  service() {
    const g = this;
    return {
      Users: {
        getProfile(user) { g._maybeFail('profile'); g.calls.profile++; return { emailAddress: 'owner@example.com', historyId: String(g.historyId), messagesTotal: Object.keys(g.messages).length }; },
        History: {
          list(user, args) {
            g._maybeFail('history');
            g.calls.history++;
            const start = Number(args.startHistoryId);
            if (start < g.minHistoryId) throw new Error('API call to gmail.users.history.list failed with error: Requested entity was not found.');
            const all = g.history.filter((h) => Number(h.id) > start);
            const offset = args.pageToken ? Number(args.pageToken) : 0;
            const size = args.maxResults || 100;
            const slice = all.slice(offset, offset + size);
            const res = { historyId: String(g.historyId) };
            if (slice.length) res.history = slice;
            if (offset + size < all.length) res.nextPageToken = String(offset + size);
            return res;
          },
        },
        Messages: {
          get(user, id) {
            g._maybeFail('get');
            g.calls.get++;
            const m = g.messages[id];
            if (!m) throw new Error('API call to gmail.users.messages.get failed with error: Requested entity was not found.');
            return JSON.parse(JSON.stringify(m));
          },
          list(user, args) {
            g._maybeFail('list');
            g.calls.list++;
            const after = Number((/after:(\d+)/.exec(args.q || '') || [])[1] || 0) * 1000;
            const msgs = Object.values(g.messages)
              .filter((m) => Number(m.internalDate) > after && !m.labelIds.includes('SENT') && !m.labelIds.includes('DRAFT'))
              .sort((a, b) => Number(b.internalDate) - Number(a.internalDate));
            const offset = args.pageToken ? Number(args.pageToken) : 0;
            const size = args.maxResults || 100;
            const res = { messages: msgs.slice(offset, offset + size).map((m) => ({ id: m.id, threadId: m.threadId })) };
            if (offset + size < msgs.length) res.nextPageToken = String(offset + size);
            return res;
          },
        },
      },
    };
  }
}

/** Build a Gmail API message resource. */
function gmailMessage(o) {
  const headers = [
    { name: 'From', value: o.from || 'Sender <sender@example.com>' },
    { name: 'Subject', value: o.subject === undefined ? 'Hello' : o.subject },
    { name: 'Date', value: 'Tue, 1 Dec 2026 19:05:00 +0000' },
  ];
  const parts = [];
  if (o.text !== undefined) parts.push({ mimeType: 'text/plain', headers: [{ name: 'Content-Type', value: 'text/plain; charset=UTF-8' }], body: { data: o.bytes ? toSigned(Buffer.from(o.text)) : b64url(o.text), size: o.text.length } });
  if (o.html !== undefined) parts.push({ mimeType: 'text/html', headers: [{ name: 'Content-Type', value: 'text/html; charset=UTF-8' }], body: { data: b64url(o.html), size: o.html.length } });
  for (const a of o.attachments || []) parts.push({ mimeType: a.mimeType || 'application/pdf', filename: a.filename, headers: a.headers || [], body: { attachmentId: 'att' + Math.random(), size: a.size || 1234 } });
  const payload = parts.length === 1 && !o.attachments
    ? Object.assign({}, parts[0], { headers: headers.concat(parts[0].headers) })
    : { mimeType: 'multipart/mixed', headers, parts };
  return { snippet: o.snippet || (o.text || '').slice(0, 100), payload };
}

// ------------------------------------------------------------------------------------------- Drive

class FakeDrive {
  constructor(world) {
    this.world = world;
    this.files = {};
    this.changes = []; // {seq, fileId, removed, time, driveId}
    this.seq = 1;
    this.rootId = 'root0000';
    this.appdata = {};
    this.appSeq = 0;
    this.failNext = [];
    this.calls = { changes: 0, list: 0, update: 0, create: 0, peek: 0 };
    this.validFrom = 0; // tokens below this are invalid
  }
  _maybeFail(op) {
    const i = this.failNext.findIndex((f) => f.op === op);
    if (i !== -1) { const f = this.failNext[i]; this.failNext.splice(i, 1); throw new Error(f.message); }
  }
  _time() { return new Date(this.world.clock.now()).toISOString(); }
  /** Create/update a file and log a change. */
  put(file, opts) {
    const prev = this.files[file.id] || {};
    const now = this._time();
    const f = Object.assign({ mimeType: 'application/pdf', parents: [this.rootId], trashed: false, ownedByMe: true, shared: false, createdTime: now, permissionIds: ['owner1'] }, prev, file, { modifiedTime: (opts && opts.keepModified) ? prev.modifiedTime || now : now });
    if (!prev.createdTime && !file.createdTime) f.createdTime = now;
    this.files[f.id] = f;
    this.changes.push({ seq: this.seq++, fileId: f.id, removed: false, time: now, driveId: f.driveId });
    return f;
  }
  remove(id) {
    delete this.files[id];
    this.changes.push({ seq: this.seq++, fileId: id, removed: true, time: this._time() });
  }
  service() {
    const d = this;
    return {
      Changes: {
        getStartPageToken() { return { startPageToken: String(d.seq) }; },
        list(token, args) {
          d._maybeFail('changes');
          if (Number(token) < d.validFrom) throw new Error('API call to drive.changes.list failed with error: Invalid Value (pageToken)');
          if (args.pageSize === 1) d.calls.peek++; else d.calls.changes++;
          const items = d.changes.filter((c) => c.seq >= Number(token));
          const page = items.slice(0, args.pageSize || 100);
          const res = { changes: page.map((c) => {
            const out = { changeType: 'file', fileId: c.fileId, removed: c.removed, time: c.time };
            if (c.driveId) out.driveId = c.driveId;
            if (!c.removed && d.files[c.fileId]) out.file = JSON.parse(JSON.stringify(d.files[c.fileId]));
            return out;
          }) };
          if (items.length > page.length) res.nextPageToken = String(page[page.length - 1].seq + 1);
          else res.newStartPageToken = String(d.seq);
          return res;
        },
      },
      Files: {
        get(id) { if (id === 'root') return { id: d.rootId }; const f = d.files[id]; if (!f) throw new Error('File not found: ' + id); return f; },
        list(args) {
          if (args.spaces === 'appDataFolder') {
            const name = (/name = '([^']+)'/.exec(args.q || '') || [])[1];
            return { files: Object.values(d.appdata).filter((f) => !name || f.name === name).map((f) => ({ id: f.id })) };
          }
          d._maybeFail('list');
          d.calls.list++;
          const all = Object.values(d.files).filter((f) => !f.driveId);
          const offset = args.pageToken ? Number(args.pageToken) : 0;
          const size = args.pageSize || 100;
          const res = { files: all.slice(offset, offset + size).map((f) => JSON.parse(JSON.stringify(f))) };
          if (offset + size < all.length) res.nextPageToken = String(offset + size);
          return res;
        },
        create(resource, blob) {
          d._maybeFail('create');
          d.calls.create++;
          const id = 'app' + (++d.appSeq);
          d.appdata[id] = { id, name: resource.name, parents: resource.parents, content: blob._buf.toString('utf8') };
          return { id };
        },
        update(resource, id, blob) {
          d._maybeFail('update');
          d.calls.update++;
          if (!d.appdata[id]) throw new Error('File not found: ' + id);
          d.appdata[id].content = blob._buf.toString('utf8');
          return { id };
        },
        remove(id) { delete d.appdata[id]; },
      },
    };
  }
  stateJson() {
    const f = Object.values(this.appdata).find((x) => x.name === 'aswan-drive-state.json');
    return f ? JSON.parse(f.content) : null;
  }
}

// ------------------------------------------------------------------------------------------- HTTP servers

class FakeTelegram {
  constructor() {
    this.sent = [];
    this.updates = [];
    this.nextUpdateId = 5000;
    this.fail = []; // {method, status, body, times}
    this.webhook = '';
    this.calls = [];
  }
  pushText(fromId, text, extra) {
    const chatType = (extra && extra.chatType) || 'private';
    const chatId = (extra && extra.chatId) || fromId;
    this.updates.push({ update_id: this.nextUpdateId++, message: { message_id: 1, text, from: { id: Number(fromId), is_bot: !!(extra && extra.isBot), first_name: 'U' }, chat: { id: Number(chatId), type: chatType } } });
  }
  /** A press on an inline button. messageId is the message that carried the button. */
  pushCallback(fromId, data, extra) {
    const chatType = (extra && extra.chatType) || 'private';
    const chatId = (extra && extra.chatId) || fromId;
    this.updates.push({ update_id: this.nextUpdateId++, callback_query: { id: 'cbq' + this.nextUpdateId, data, chat_instance: 'ci',
      from: { id: Number(fromId), is_bot: false, first_name: 'U' },
      message: { message_id: (extra && extra.messageId) || 77, chat: { id: Number(chatId), type: chatType }, text: 'notification' } } });
  }
  handle(method, payload) {
    this.calls.push({ method, payload });
    const fi = this.fail.findIndex((f) => f.method === method || f.method === '*');
    if (fi !== -1) {
      const f = this.fail[fi];
      if (!f.times || --f.times <= 0) this.fail.splice(fi, 1);
      return { status: f.status, body: f.body || { ok: false, error_code: f.status, description: f.description || 'error' } };
    }
    switch (method) {
      case 'getMe': return { status: 200, body: { ok: true, result: { id: 7000000001, is_bot: true, username: 'aswan_test_bot' } } };
      case 'sendMessage': {
        if (payload.parse_mode === 'HTML' && /<(?!\/?(b|i|a|code|pre)\b)[a-z]/i.test(payload.text)) {
          return { status: 400, body: { ok: false, error_code: 400, description: "Bad Request: can't parse entities: unsupported start tag" } };
        }
        this.sent.push(payload);
        return { status: 200, body: { ok: true, result: { message_id: this.sent.length } } };
      }
      case 'getUpdates': {
        if (this.webhook) return { status: 409, body: { ok: false, error_code: 409, description: 'Conflict: can\'t use getUpdates method while webhook is active' } };
        const off = payload.offset || 0;
        this.updates = this.updates.filter((u) => u.update_id >= off);
        return { status: 200, body: { ok: true, result: this.updates.slice(0, payload.limit || 100) } };
      }
      case 'deleteWebhook': this.webhook = ''; return { status: 200, body: { ok: true, result: true } };
      case 'getWebhookInfo': return { status: 200, body: { ok: true, result: { url: this.webhook } } };
      case 'setMyCommands': return { status: 200, body: { ok: true, result: true } };
      case 'answerCallbackQuery':
        // Polling answers minutes later: the real API then says the query is too old.
        if (this.callbackTooOld) return { status: 400, body: { ok: false, error_code: 400, description: 'Bad Request: query is too old and response timeout expired or query ID is invalid' } };
        return { status: 200, body: { ok: true, result: true } };
      default: return { status: 404, body: { ok: false, description: 'Not Found' } };
    }
  }
  texts() { return this.sent.map((s) => s.text); }
}

class FakeAi {
  constructor(provider) {
    this.provider = provider;
    this.calls = [];
    this.queue = []; // responses to return: {status, body} or 'throw'
  }
  okBody(summary) {
    const s = Object.assign({ main_topic: 'اعتماد العقد', summary: 'تطلب الشركة اعتماد العقد قبل الخميس.', required_actions: ['مراجعة العقد واعتماده'], deadlines: [{ description: 'اعتماد العقد', date: 'الخميس' }], requires_response: true, importance: 'high' }, summary || {});
    if (this.provider === 'gemini') return { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(s) }] } }] };
    return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(s) } }] };
  }
  handle(url, opts) {
    this.calls.push({ url, opts, payload: JSON.parse(opts.payload) });
    const next = this.queue.length ? this.queue.shift() : { status: 200, body: this.okBody() };
    if (next === 'throw') throw new Error('Exception: Timeout: ' + url);
    return next;
  }
}

// ------------------------------------------------------------------------------------------- world

function createWorld(options) {
  const o = options || {};
  const world = {
    props: {},
    propReads: 0,
    propWrites: 0,
    sleeps: [],
    logs: [],
    cache: {},
    triggers: [],
    lock: o.sharedLock || { held: false },
    fetches: [],
    failWrites: null,
    clock: null,
  };
  let now = o.now ? Date.parse(o.now) : Date.parse('2026-12-02T10:00:00Z');
  world.clock = { now: () => now, set: (iso) => { now = Date.parse(iso); }, advance: (ms) => { now += ms; } };
  world.gmail = new FakeGmail(world);
  world.drive = new FakeDrive(world);
  world.telegram = new FakeTelegram();
  world.gemini = new FakeAi('gemini');
  world.openai = new FakeAi('openai');

  const UrlFetchApp = {
    fetch(url, opts) {
      world.fetches.push({ url, method: (opts && opts.method) || 'get' });
      if (world.networkDown) throw new Error('Exception: Address unavailable: ' + url.replace(/bot[^/]+/, 'bot<t>'));
      const respond = ({ status, body, headers }) => ({
        getResponseCode: () => status,
        getContentText: () => (typeof body === 'string' ? body : JSON.stringify(body)),
        getHeaders: () => headers || {},
      });
      let m;
      if ((m = /^https:\/\/api\.telegram\.org\/bot([^/]+)\/(\w+)$/.exec(url))) {
        if (world.telegram.timeoutAfterDelivery && m[2] === 'sendMessage') {
          // Telegram accepted the message but the response never arrived in time.
          world.telegram.timeoutAfterDelivery--;
          world.telegram.handle(m[2], JSON.parse(opts.payload || '{}'));
          throw new Error('Exception: Timeout: ' + url.replace(/bot[^/]+/, 'bot<t>'));
        }
        if (m[1] !== FAKE.botToken) return respond({ status: 401, body: { ok: false, error_code: 401, description: 'Unauthorized' } });
        return respond(world.telegram.handle(m[2], JSON.parse(opts.payload || '{}')));
      }
      if (url.startsWith('https://generativelanguage.googleapis.com/')) return respond(world.gemini.handle(url, opts));
      if (url.startsWith('https://api.openai.com/')) return respond(world.openai.handle(url, opts));
      if ((m = /^https:\/\/www\.googleapis\.com\/drive\/v3\/files\/([^?]+)\?alt=media$/.exec(url))) {
        const f = world.drive.appdata[decodeURIComponent(m[1])];
        if (!f) return respond({ status: 404, body: { error: { code: 404 } } });
        return respond({ status: 200, body: f.content });
      }
      throw new Error('Unexpected network call in test: ' + url);
    },
  };

  const lockObj = {
    tryLock(ms) { if (world.lock.held) return false; world.lock.held = true; return true; },
    waitLock(ms) { if (world.lock.held) throw new Error('Lock timeout'); world.lock.held = true; },
    releaseLock() { world.lock.held = false; },
  };

  const triggerBuilder = (handler) => {
    const t = { handler, minutes: null };
    const b = {
      timeBased() { return b; },
      everyMinutes(n) { if (![1, 5, 10, 15, 30].includes(n)) throw new Error('Invalid minutes'); t.minutes = n; return b; },
      create() { const trig = { getHandlerFunction: () => t.handler, minutes: t.minutes }; world.triggers.push(trig); return trig; },
    };
    return b;
  };

  const sandbox = {
    console: {
      log: (...a) => world.logs.push(['log', a.join(' ')]),
      warn: (...a) => world.logs.push(['warn', a.join(' ')]),
      error: (...a) => world.logs.push(['error', a.join(' ')]),
    },
    PropertiesService: makeProperties(world),
    LockService: { getScriptLock: () => lockObj },
    CacheService: { getScriptCache: () => ({ get: (k) => world.cache[k] || null, put: (k, v) => { world.cache[k] = v; } }) },
    Utilities: makeUtilities(world),
    UrlFetchApp,
    ScriptApp: {
      getOAuthToken: () => 'test-oauth-token',
      getProjectTriggers: () => world.triggers.slice(),
      deleteTrigger: (t) => { world.triggers = world.triggers.filter((x) => x !== t); },
      newTrigger: triggerBuilder,
    },
    Gmail: world.gmail.service(),
    Drive: world.drive.service(),
  };
  // Date.now() inside the bundle follows the fake clock.
  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...args) { if (args.length === 0) super(world.clock.now()); else super(...args); }
    static now() { return world.clock.now(); }
  }
  sandbox.Date = FakeDate;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(BUNDLE, 'utf8'), ctx, { filename: 'Code.gs' });
  world.ctx = ctx;
  world.run = (expr) => vm.runInContext(expr, ctx);

  /** Standard configured project. */
  world.configure = (extra) => {
    const base = {};
    base[['TELEGRAM', 'BOT', 'TOKEN'].join('_')] = FAKE.botToken;
    base.TELEGRAM_OWNER_ID = FAKE.ownerId;
    Object.assign(world.props, base, extra || {});
  };
  world.sentTexts = () => world.telegram.texts();
  world.aiFetches = () => world.fetches.filter((f) => /generativelanguage|openai/.test(f.url));
  world.allLogs = () => world.logs.map((l) => l[1]).join('\n');
  return world;
}

/** Setting names used as computed keys in tests (keeps `NAME: value` secret patterns out of the code). */
const K = { GEMINI: 'GEMINI_API_KEY', OPENAI: 'OPENAI_API_KEY' };

module.exports = { createWorld, gmailMessage, b64url, FAKE, K, toSigned, formatDate };
