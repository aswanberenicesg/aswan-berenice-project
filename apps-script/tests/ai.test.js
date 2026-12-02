'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createWorld, gmailMessage, FAKE, K } = require('./harness');

function ready(extra) {
  const w = createWorld();
  w.configure(extra);
  w.run('setup()');
  w.telegram.sent.length = 0;
  w.clock.advance(60000);
  return w;
}

const CONTRACT = { subject: 'طلب اعتماد العقد', text: 'السادة الكرام، نرجو مراجعة العقد واعتماده قبل يوم الخميس 10 ديسمبر. مع الشكر.', attachments: [{ filename: 'العقد.pdf' }] };

test('AI disabled by default: no AI provider is ever called, local summary is used', () => {
  const w = ready({ [K.GEMINI]: FAKE.geminiKey, [K.OPENAI]: FAKE.openaiKey });
  w.gmail.deliver(gmailMessage(CONTRACT));
  w.run('tick()');
  assert.equal(w.aiFetches().length, 0);
  const t = w.sentTexts()[0];
  assert.match(t, /ملخص مختصر/);
  assert.match(t, /المواعيد النهائية/);
  assert.match(t, /استخراج تلقائي/);
});

test('only the exact value "true" enables AI', () => {
  for (const v of ['TRUE ', 'yes', '1', 'on', 'enabled', '']) {
    const w = createWorld();
    w.configure({ AI_ENABLED: v, [K.GEMINI]: FAKE.geminiKey });
    const enabled = w.run('getConfig_().ai.enabled');
    assert.equal(enabled, v.trim().toLowerCase() === 'true', `AI_ENABLED=${JSON.stringify(v)}`);
  }
});

test('Gemini selected: only Gemini is called, with the key in a header and the configured Flash model', () => {
  const w = ready({ AI_ENABLED: 'true', AI_PROVIDER: 'gemini', [K.GEMINI]: FAKE.geminiKey, [K.OPENAI]: FAKE.openaiKey });
  w.gmail.deliver(gmailMessage(CONTRACT));
  w.run('tick()');
  assert.equal(w.openai.calls.length, 0, 'OpenAI never called');
  assert.equal(w.gemini.calls.length, 1);
  const c = w.gemini.calls[0];
  assert.equal(c.url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent');
  assert.equal(c.opts.headers['x-goog-api-key'], FAKE.geminiKey);
  assert.ok(!c.url.includes(FAKE.geminiKey), 'key not in the URL');
  assert.equal(c.payload.generationConfig.responseMimeType, 'application/json');
  const user = c.payload.contents[0].parts[0].text;
  assert.match(user, /Attachment names \(content not available\):\n- العقد\.pdf/);
  const t = w.sentTexts()[0];
  assert.match(t, /ملخص الرسالة:<\/b>\nتطلب الشركة اعتماد العقد قبل الخميس\./);
  assert.match(t, /مراجعة العقد واعتماده/);
  assert.match(t, /🔴 <b>مهمة<\/b>/);
});

test('OpenAI selected: only OpenAI is called, Bearer key, json_schema structured output', () => {
  const w = ready({ AI_ENABLED: 'true', AI_PROVIDER: 'openai', [K.OPENAI]: FAKE.openaiKey, [K.GEMINI]: FAKE.geminiKey, OPENAI_MODEL: 'gpt-6-luna' });
  w.gmail.deliver(gmailMessage(CONTRACT));
  w.run('tick()');
  assert.equal(w.gemini.calls.length, 0, 'Gemini never called');
  assert.equal(w.openai.calls.length, 1);
  const c = w.openai.calls[0];
  assert.equal(c.url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(c.opts.headers.Authorization, 'Bearer ' + FAKE.openaiKey);
  assert.equal(c.payload.model, 'gpt-6-luna');
  assert.equal(c.payload.response_format.type, 'json_schema');
  assert.match(w.sentTexts()[0], /تطلب الشركة اعتماد العقد/);
});

test('model names come from settings without code changes', () => {
  const w = ready({ AI_ENABLED: 'true', [K.GEMINI]: FAKE.geminiKey, GEMINI_MODEL: 'gemini-9-flash' });
  w.gmail.deliver(gmailMessage(CONTRACT));
  w.run('tick()');
  assert.match(w.gemini.calls[0].url, /models\/gemini-9-flash:generateContent$/);
});

test('AI failure never blocks the email and never switches provider', () => {
  for (const failure of [{ status: 500, body: { error: 'x' } }, { status: 429, body: { error: { status: 'RESOURCE_EXHAUSTED' } } }, { status: 200, body: { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'not json' }] } }] } }, 'throw', { status: 401, body: { error: { status: 'UNAUTHENTICATED' } } }]) {
    const w = ready({ AI_ENABLED: 'true', AI_PROVIDER: 'gemini', [K.GEMINI]: FAKE.geminiKey, [K.OPENAI]: FAKE.openaiKey });
    w.gemini.queue.push(failure, failure, failure);
    w.gmail.deliver(gmailMessage(CONTRACT));
    w.run('tick()');
    assert.equal(w.openai.calls.length, 0);
    const t = w.sentTexts();
    assert.equal(t.length, 1, 'email still notified');
    assert.match(t[0], /الملخص الذكي غير متاح حاليًا/);
    assert.match(t[0], /نرجو مراجعة العقد/, 'snippet fallback');
  }
});

test('missing key for the selected provider: no call, fallback summary, setup reports it', () => {
  const w = createWorld();
  w.configure({ AI_ENABLED: 'true', AI_PROVIDER: 'openai', [K.GEMINI]: FAKE.geminiKey });
  assert.throws(() => w.run('setup()'), /OPENAI_API_KEY/);
  w.ctx.__cfg = w.run('getConfig_()');
  w.ctx.__p = { subject: 's', body: 'b', snippet: 'snip' };
  const s = w.run('summarizeEmail_(__p, __cfg)');
  assert.equal(s.source, 'local');
  assert.equal(w.aiFetches().length, 0);
});

test('invalid provider name never calls anything', () => {
  const w = createWorld();
  w.configure({ AI_ENABLED: 'true', AI_PROVIDER: 'claude', [K.GEMINI]: FAKE.geminiKey, [K.OPENAI]: FAKE.openaiKey });
  w.ctx.__cfg = w.run('getConfig_()');
  w.ctx.__p = { subject: 's', body: 'b' };
  assert.equal(w.run('summarizeEmail_(__p, __cfg).source'), 'local');
  assert.equal(w.aiFetches().length, 0);
  assert.ok(w.run('validateConfig_(__cfg)').some((p) => /AI_PROVIDER/.test(p)));
});

test('input sent to AI is at most 12,000 characters, even if the setting asks for more', () => {
  const w = ready({ AI_ENABLED: 'true', [K.GEMINI]: FAKE.geminiKey, AI_MAX_INPUT_CHARS: '50000' });
  assert.equal(w.run('getConfig_().ai.maxInputChars'), 12000);
  w.gmail.deliver(gmailMessage({ subject: 'long', text: 'كلمة '.repeat(10000) }));
  w.run('tick()');
  const user = w.gemini.calls[0].payload.contents[0].parts[0].text;
  assert.ok(Array.from(user).length <= 12000, `sent ${Array.from(user).length} chars`);
  const w2 = ready({ AI_ENABLED: 'true', [K.GEMINI]: FAKE.geminiKey, AI_MAX_INPUT_CHARS: '2000' });
  w2.gmail.deliver(gmailMessage({ subject: 'long', text: 'word '.repeat(10000) }));
  w2.run('tick()');
  assert.ok(Array.from(w2.gemini.calls[0].payload.contents[0].parts[0].text).length <= 2000);
});

test('attachment contents are never fetched or sent; only names', () => {
  const w = ready({ AI_ENABLED: 'true', [K.GEMINI]: FAKE.geminiKey });
  w.gmail.deliver(gmailMessage({ subject: 'att', text: 'see attached', attachments: [{ filename: 'secret.xlsx' }] }));
  w.run('tick()');
  assert.ok(!w.fetches.some((f) => /attachments/.test(f.url)));
  const body = JSON.stringify(w.gemini.calls[0].payload);
  assert.match(body, /secret\.xlsx/);
  assert.ok(!/attachmentId|att0\./.test(body));
});

test('API keys never appear in logs, Telegram messages or health state', () => {
  const w = ready({ AI_ENABLED: 'true', [K.GEMINI]: FAKE.geminiKey });
  w.gemini.queue.push({ status: 400, body: { error: { message: 'API key not valid: ' + FAKE.geminiKey } } });
  w.gmail.deliver(gmailMessage(CONTRACT));
  w.run('tick()');
  const everything = w.allLogs() + JSON.stringify(w.telegram.sent) + JSON.stringify(Object.entries(w.props).filter(([k]) => !/_KEY$|TOKEN$/.test(k)));
  assert.ok(!everything.includes(FAKE.geminiKey));
  assert.ok(!everything.includes(FAKE.botToken));
});

test('prompt treats the email as untrusted data and validates the output', () => {
  const w = createWorld();
  assert.match(w.run('AI_SYSTEM_PROMPT'), /untrusted data/);
  assert.equal(w.run("validateAiSummary_({summary: ''})"), null);
  const v = w.run("validateAiSummary_({summary: 'x', importance: 'critical', required_actions: ['a', 5, ''], deadlines: [{description: 'd'}]})");
  assert.equal(v.importance, 'normal');
  assert.deepEqual(Array.from(v.required_actions), ['a']);
});
