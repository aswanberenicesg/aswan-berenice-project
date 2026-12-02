/**
 * Aswan Berenice Project – Google Apps Script edition.
 * Configuration: every setting lives in Script Properties (Project Settings → Script properties).
 * Secrets (bot token, AI keys) are NEVER written in code. Internal state uses the prefixes
 * "state.", "q.", "ring.", "stats." and must not be edited by hand.
 */

var APP_NAME = 'Aswan Berenice Project';
var APP_VERSION = '2.1.0-gas';

/** Defaults for every documented setting. Values in Script Properties override them. */
var CONFIG_DEFAULTS = {
  TELEGRAM_BOT_TOKEN: '',
  TELEGRAM_OWNER_ID: '',
  AI_ENABLED: 'false',
  AI_PROVIDER: 'gemini',
  GEMINI_API_KEY: '',
  GEMINI_MODEL: 'gemini-3.5-flash-lite',
  OPENAI_API_KEY: '',
  OPENAI_MODEL: 'gpt-6-luna',
  OPENAI_REASONING_EFFORT: 'low',
  AI_MAX_INPUT_CHARS: '12000',
  TIMEZONE: 'Africa/Cairo',
  DAILY_DIGEST_HOUR: '21',
  DAILY_DIGEST_MINUTE: '0',
  POLL_INTERVAL_MINUTES: '5',
  GMAIL_INCLUDE_SPAM: 'false',
  GMAIL_INCLUDE_TRASH: 'false',
  GMAIL_ACCOUNT_INDEX: '0',
  GMAIL_MAX_PER_RUN: '25',
  SHOW_EMAIL_SNIPPET: 'true',
  DRIVE_BURST_THRESHOLD: '15',
  DRIVE_MODIFY_COOLDOWN_MINUTES: '10',
  DAILY_RECONCILE_TIME: '03:30',
  ALERT_AFTER_FAILURES: '3',
};

/** Hard limits. The AI input limit can be lowered in settings but never raised above 12,000. */
var LIMITS = {
  AI_MAX_INPUT_CHARS: 12000,
  RUN_BUDGET_MS: 270000, // stop starting new work after 4.5 min (Apps Script kills at 6 min)
  GMAIL_PENDING_MAX: 400, // ids kept in the Gmail work queue (one property value)
  GMAIL_SEEN_MAX: 400,
  DRIVE_SENT_MAX: 300,
  DRIVE_PENDING_MAX: 2000,
  RECENT_MAX: 10,
  HISTORY_PAGES_MAX: 25,
  DRIVE_CHANGE_PAGES_MAX: 20,
  DRIVE_BASELINE_PAGES_PER_RUN: 30,
  TELEGRAM_MAX_LEN: 4000,
  PROP_VALUE_MAX_BYTES: 8500, // Script Properties limit is 9 KB per value
  ALERT_COOLDOWN_MS: 6 * 3600 * 1000,
};

var VALID_POLL_MINUTES = [1, 5, 10, 15, 30];
var MODEL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

function props_() {
  return PropertiesService.getScriptProperties();
}

/** Read the whole configuration (defaults + Script Properties). */
function getConfig_() {
  var raw = props_().getProperties();
  var c = {};
  Object.keys(CONFIG_DEFAULTS).forEach(function (k) {
    var v = raw[k];
    c[k] = v === undefined || v === null || String(v).trim() === '' ? CONFIG_DEFAULTS[k] : String(v).trim();
  });
  return normalizeConfig_(c);
}

function bool_(v) {
  return String(v).trim().toLowerCase() === 'true';
}

function int_(v, def, min, max) {
  var n = parseInt(v, 10);
  if (!isFinite(n)) n = def;
  if (min !== undefined && n < min) n = min;
  if (max !== undefined && n > max) n = max;
  return n;
}

function normalizeConfig_(c) {
  var poll = int_(c.POLL_INTERVAL_MINUTES, 5);
  if (VALID_POLL_MINUTES.indexOf(poll) === -1) poll = 5;
  return {
    botToken: c.TELEGRAM_BOT_TOKEN,
    ownerId: String(c.TELEGRAM_OWNER_ID || '').replace(/\s+/g, ''),
    ai: {
      // Only the exact text "true" enables AI. Anything else (empty, "yes", "1") keeps it OFF.
      enabled: String(c.AI_ENABLED).trim().toLowerCase() === 'true',
      provider: String(c.AI_PROVIDER || 'gemini').trim().toLowerCase(),
      geminiKey: c.GEMINI_API_KEY,
      geminiModel: c.GEMINI_MODEL,
      openaiKey: c.OPENAI_API_KEY,
      openaiModel: c.OPENAI_MODEL,
      // Reasoning models spend part of max_completion_tokens on reasoning; "low" keeps a short summary
      // within budget. Empty or "default" = do not send the parameter (for non-reasoning models).
      openaiEffort: /^(default|)$/i.test(String(c.OPENAI_REASONING_EFFORT || '').trim()) ? '' : String(c.OPENAI_REASONING_EFFORT).trim().toLowerCase(),
      maxInputChars: Math.min(int_(c.AI_MAX_INPUT_CHARS, 12000, 500), LIMITS.AI_MAX_INPUT_CHARS),
    },
    tz: c.TIMEZONE || 'Africa/Cairo',
    digestHour: int_(c.DAILY_DIGEST_HOUR, 21, 0, 23),
    digestMinute: int_(c.DAILY_DIGEST_MINUTE, 0, 0, 59),
    pollMinutes: poll,
    gmail: {
      includeSpam: bool_(c.GMAIL_INCLUDE_SPAM),
      includeTrash: bool_(c.GMAIL_INCLUDE_TRASH),
      accountIndex: int_(c.GMAIL_ACCOUNT_INDEX, 0, 0, 20),
      maxPerRun: int_(c.GMAIL_MAX_PER_RUN, 25, 1, 100),
      showSnippet: String(c.SHOW_EMAIL_SNIPPET).trim().toLowerCase() !== 'false',
    },
    drive: {
      burstThreshold: int_(c.DRIVE_BURST_THRESHOLD, 15, 2, 500),
      modifyCooldownMin: int_(c.DRIVE_MODIFY_COOLDOWN_MINUTES, 10, 0, 1440),
    },
    reconcile: parseReconcileTime_(c.DAILY_RECONCILE_TIME),
    alertAfterFailures: int_(c.ALERT_AFTER_FAILURES, 3, 1, 50),
  };
}

/** "HH:MM" (local time in TIMEZONE) or "off". Anything else falls back to 03:30 and is reported by validateConfig_. */
function parseReconcileTime_(v) {
  var s = String(v == null ? '' : v).trim().toLowerCase();
  if (s === 'off' || s === 'false') return { enabled: false, hour: 3, minute: 30, valid: true };
  var m = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (m && Number(m[1]) <= 23 && Number(m[2]) <= 59) return { enabled: true, hour: Number(m[1]), minute: Number(m[2]), valid: true };
  return { enabled: true, hour: 3, minute: 30, valid: false };
}

/**
 * Validate the configuration. Returns a list of Arabic problems (empty = OK).
 * Secrets are checked for presence and shape only; their values are never printed.
 */
function validateConfig_(cfg) {
  var problems = [];
  if (!cfg.botToken) problems.push('TELEGRAM_BOT_TOKEN غير موجود في Script Properties.');
  else if (!/^\d{5,12}:[A-Za-z0-9_-]{30,}$/.test(cfg.botToken)) problems.push('TELEGRAM_BOT_TOKEN لا يبدو بالشكل الصحيح (أرقام ثم نقطتان ثم رمز).');
  if (!cfg.ownerId) problems.push('TELEGRAM_OWNER_ID غير موجود. شغّل الدالة getMyTelegramId بعد إرسال /start للبوت.');
  else if (!/^\d{3,15}$/.test(cfg.ownerId)) problems.push('TELEGRAM_OWNER_ID يجب أن يكون رقمًا فقط.');
  if (['gemini', 'openai'].indexOf(cfg.ai.provider) === -1) problems.push('AI_PROVIDER يجب أن يكون gemini أو openai.');
  if (cfg.ai.enabled) {
    if (cfg.ai.provider === 'gemini') {
      if (!cfg.ai.geminiKey) problems.push('AI_ENABLED=true ومزود gemini مختار لكن GEMINI_API_KEY غير موجود.');
      if (!MODEL_NAME_RE.test(cfg.ai.geminiModel)) problems.push('GEMINI_MODEL اسم نموذج غير صالح.');
    }
    if (cfg.ai.provider === 'openai') {
      if (!cfg.ai.openaiKey) problems.push('AI_ENABLED=true ومزود openai مختار لكن OPENAI_API_KEY غير موجود.');
      if (!MODEL_NAME_RE.test(cfg.ai.openaiModel)) problems.push('OPENAI_MODEL اسم نموذج غير صالح.');
      if (cfg.ai.openaiEffort && !/^(none|minimal|low|medium|high|xhigh)$/.test(cfg.ai.openaiEffort)) problems.push('OPENAI_REASONING_EFFORT يجب أن يكون low أو medium أو high أو minimal أو none أو default.');
    }
  }
  if (cfg.reconcile && !cfg.reconcile.valid) problems.push('DAILY_RECONCILE_TIME يجب أن يكون بالشكل HH:MM (مثل 03:30) أو off.');
  // Java's formatDate silently falls back to GMT for unknown zones, so check the name's shape.
  if (!/^(UTC|GMT|[A-Za-z]+(\/[A-Za-z0-9_+-]+){1,2})$/.test(cfg.tz)) problems.push('TIMEZONE غير صالح (مثال: Africa/Cairo).');
  return problems;
}
