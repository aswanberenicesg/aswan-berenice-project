'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createWorld, FAKE } = require('./harness');

test('setup refuses to run with missing or malformed settings (and prints no secret)', () => {
  const w = createWorld();
  assert.throws(() => w.run('setup()'), /TELEGRAM_BOT_TOKEN/);
  w.configure({ TELEGRAM_OWNER_ID: 'abc' });
  assert.throws(() => w.run('setup()'), /TELEGRAM_OWNER_ID/);
  w.props.TELEGRAM_OWNER_ID = FAKE.ownerId;
  w.props.TIMEZONE = 'Mars/Olympus Mons';
  assert.throws(() => w.run('setup()'), /TIMEZONE/);
  assert.ok(!w.allLogs().includes(FAKE.botToken));
});

test('setup: validates the bot, removes any webhook, registers commands, initializes, installs one trigger, greets', () => {
  const w = createWorld();
  w.configure({ POLL_INTERVAL_MINUTES: '10' });
  w.telegram.webhook = 'https://old.example.com/hook';
  w.run('setup()');
  const methods = w.telegram.calls.map((c) => c.method);
  assert.deepEqual(methods.slice(0, 3), ['getMe', 'deleteWebhook', 'setMyCommands']);
  assert.equal(w.telegram.webhook, '');
  assert.ok(w.props['state.gmail.historyId']);
  assert.ok(w.props['state.drive.tokenHint']);
  assert.equal(w.triggers.length, 1);
  assert.equal(w.triggers[0].getHandlerFunction(), 'tick');
  assert.equal(w.triggers[0].minutes, 10);
  assert.match(w.sentTexts()[0], /تم إعداد Aswan Berenice Project بنجاح/);
  // running setup again does not duplicate the trigger
  w.run('setup()');
  assert.equal(w.triggers.length, 1);
});

test('unsupported poll interval falls back to 5 minutes', () => {
  const w = createWorld();
  w.configure({ POLL_INTERVAL_MINUTES: '2' });
  assert.equal(w.run('getConfig_().pollMinutes'), 5);
});

test('defaults: AI off, Gemini provider, Flash-Lite model, 12,000 chars, Cairo, 21:00', () => {
  const w = createWorld();
  const c = w.run('getConfig_()');
  assert.equal(c.ai.enabled, false);
  assert.equal(c.ai.provider, 'gemini');
  assert.equal(c.ai.geminiModel, 'gemini-3.5-flash-lite');
  assert.equal(c.ai.openaiModel, 'gpt-6-luna');
  assert.equal(c.ai.maxInputChars, 12000);
  assert.equal(c.tz, 'Africa/Cairo');
  assert.equal(c.digestHour, 21);
  assert.equal(c.digestMinute, 0);
});

test('tick without configuration does nothing and reports it', () => {
  const w = createWorld();
  w.run('tick()');
  assert.equal(w.fetches.length, 0);
  assert.match(w.allLogs(), /TELEGRAM_BOT_TOKEN \/ TELEGRAM_OWNER_ID missing/);
});

test('showStatus prints plain text', () => {
  const w = createWorld();
  w.configure();
  w.run('setup()');
  const s = w.run('showStatus()');
  assert.match(s, /حالة النظام/);
  assert.ok(!/<b>/.test(s));
});
