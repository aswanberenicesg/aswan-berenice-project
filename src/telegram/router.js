'use strict';
/**
 * Telegram update routing with owner authorization. Only the configured owner, in a
 * private chat, may run commands or read data. Everyone else gets "unauthorized"
 * before any database query runs.
 */

const COMMANDS = {
  start: 'start', help: 'help', status: 'status', today: 'today', gmail: 'gmail', drive: 'drive',
  // Arabic aliases (plain text, no slash)
  'مساعدة': 'help', 'الحالة': 'status', 'اليوم': 'today', 'البريد': 'gmail', 'درايف': 'drive',
};

const CALLBACK_RE = /^(g|d):([A-Za-z0-9_-]{1,64})$/;

function extract(update) {
  const u = update || {};
  if (u.callback_query) {
    const cq = u.callback_query;
    return {
      kind: 'callback',
      from: cq.from || {},
      chat: (cq.message && cq.message.chat) || {},
      data: String(cq.data || ''),
      callback_query_id: cq.id || null,
    };
  }
  const msg = u.message || u.edited_message || null;
  if (msg) return { kind: 'message', from: msg.from || {}, chat: msg.chat || {}, data: String(msg.text || ''), callback_query_id: null };
  return null;
}

/**
 * @param {object} update Telegram update
 * @param {string|number|null} ownerId configured owner Telegram user id
 * @returns {{action: string, chat_id?: string, user_id?: string, ref?: string, callback_query_id?: string, username?: string, text_preview?: string}}
 */
function route(update, ownerId) {
  const x = extract(update);
  if (!x) return { action: 'ignore' };
  const userId = x.from.id != null ? String(x.from.id) : '';
  const chatId = x.chat.id != null ? String(x.chat.id) : userId;
  const base = {
    chat_id: chatId,
    user_id: userId,
    username: x.from.username || null,
    callback_query_id: x.callback_query_id,
  };
  const owner = ownerId == null ? '' : String(ownerId).trim();
  const authorized = owner !== '' && userId === owner && (x.chat.type === 'private' || chatId === owner) && !x.from.is_bot;
  if (!authorized) {
    return Object.assign(base, { action: 'unauthorized', owner_configured: owner !== '', text_preview: x.data.slice(0, 64) });
  }
  if (x.kind === 'callback') {
    const m = x.data.match(CALLBACK_RE);
    if (!m) return Object.assign(base, { action: 'unknown' });
    return Object.assign(base, { action: m[1] === 'g' ? 'details_gmail' : 'details_drive', ref: m[2] });
  }
  const t = x.data.trim();
  const cmd = t.match(/^\/([A-Za-z][A-Za-z0-9_-]*)(?:@[A-Za-z0-9_]+)?(?:\s+(.*))?$/);
  if (cmd) {
    const name = cmd[1].toLowerCase();
    if (name.startsWith('g_') || name.startsWith('d_')) {
      const ref = cmd[1].slice(2);
      if (/^[A-Za-z0-9_-]{1,64}$/.test(ref)) return Object.assign(base, { action: name[0] === 'g' ? 'details_gmail' : 'details_drive', ref });
    }
    return Object.assign(base, { action: COMMANDS[name] || 'unknown' });
  }
  if (COMMANDS[t]) return Object.assign(base, { action: COMMANDS[t] });
  return Object.assign(base, { action: 'unknown' });
}

module.exports = { route, extract, CALLBACK_RE };
