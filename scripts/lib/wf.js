'use strict';
/** Minimal builder for n8n workflow JSON with deterministic ids and layout. */
const crypto = require('crypto');
const { bundle } = require('./bundle');

const CREDENTIALS = {
  postgres: { type: 'postgres', id: 'AswanCredPg00001', name: 'Aswan Postgres' },
  google: { type: 'googleOAuth2Api', id: 'AswanCredGoogle1', name: 'Aswan Google OAuth2' },
  openai: { type: 'httpHeaderAuth', id: 'AswanCredOpenAI1', name: 'Aswan OpenAI API Key' },
  gemini: { type: 'httpHeaderAuth', id: 'AswanCredGemini1', name: 'Aswan Gemini API Key' },
  telegram: { type: 'telegramApi', id: 'AswanCredTgram01', name: 'Aswan Telegram Bot' },
};

const WORKFLOW_IDS = {
  gmail: 'AswanWF01GmailMn',
  drive: 'AswanWF02DriveMn',
  ai: 'AswanWF03AISumm0',
  dispatcher: 'AswanWF04Dispat0',
  daily: 'AswanWF05Daily00',
  errors: 'AswanWF06ErrRec0',
  commands: 'AswanWF07TgCmds0',
  sync: 'AswanWF08InitSy0',
};

function uuid(seed) {
  const h = crypto.createHash('sha256').update(seed).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function cred(kind) {
  const c = CREDENTIALS[kind];
  return { [c.type]: { id: c.id, name: c.name } };
}

class Workflow {
  constructor(key, name, opts) {
    this.key = key;
    this.id = WORKFLOW_IDS[key];
    this.name = name;
    this.opts = opts || {};
    this.nodes = [];
    this.connections = {};
    this.col = 0;
    this.rows = {};
  }

  add(name, type, typeVersion, parameters, extra) {
    if (this.nodes.some((n) => n.name === name)) throw new Error(`Duplicate node name ${name} in ${this.name}`);
    const e = extra || {};
    const col = e.col !== undefined ? e.col : this.nodes.length;
    const row = e.row || 0;
    const node = {
      parameters: parameters || {},
      id: uuid(`${this.id}:${name}`),
      name,
      type,
      typeVersion,
      position: [col * 240, row * 200],
    };
    for (const k of ['credentials', 'onError', 'retryOnFail', 'maxTries', 'waitBetweenTries', 'executeOnce', 'alwaysOutputData', 'notes', 'webhookId', 'notesInFlow']) {
      if (e[k] !== undefined) node[k] = e[k];
    }
    if (e.notes && e.notesInFlow === undefined) node.notesInFlow = false;
    this.nodes.push(node);
    return name;
  }

  connect(from, to, output, input) {
    const out = output || 0;
    if (!this.connections[from]) this.connections[from] = { main: [] };
    const main = this.connections[from].main;
    while (main.length <= out) main.push([]);
    main[out].push({ node: to, type: 'main', index: input || 0 });
  }

  chain(...names) {
    for (let i = 0; i < names.length - 1; i++) this.connect(names[i], names[i + 1]);
  }

  toJSON() {
    const settings = Object.assign({
      executionOrder: 'v1',
      timezone: 'Africa/Cairo',
      saveManualExecutions: true,
      callerPolicy: 'workflowsFromSameOwner',
    }, this.opts.settings || {});
    if (this.opts.errorWorkflow !== false) settings.errorWorkflow = WORKFLOW_IDS.errors;
    return {
      id: this.id,
      name: this.name,
      active: !!this.opts.active,
      nodes: this.nodes,
      connections: this.connections,
      settings,
      pinData: {},
      meta: { templateCredsSetupCompleted: true },
      tags: [],
    };
  }
}

// ------------------------------------------------------------------ node helpers

function code(modules, body) {
  const prefix = modules && modules.length ? `${bundle(modules)}\n\n` : '';
  return { jsCode: `${prefix}${body.trim()}\n` };
}

function codeNode(wf, name, modules, body, extra) {
  return wf.add(name, 'n8n-nodes-base.code', 2, code(modules, body), extra);
}

/** Postgres executeQuery with one jsonb/text parameter. */
function pgNode(wf, name, query, param, extra) {
  const options = {};
  if (param !== undefined && param !== null) options.queryReplacement = param;
  return wf.add(name, 'n8n-nodes-base.postgres', 2.6, {
    operation: 'executeQuery',
    query,
    options,
  }, Object.assign({ credentials: cred('postgres'), retryOnFail: true, maxTries: 3, waitBetweenTries: 2000 }, extra || {}));
}

/**
 * HTTP Request (v4.2 by default; the AI nodes use v4.5, whose error output also carries `details`
 * with the HTTP status and the parsed error body. v4.2 drops the body of a 429 response).
 * spec: {method, url, auth: 'google'|'openai'|'gemini'|null, query: [[k,v]], jsonBody, paginateToken, maxPages, timeout, version}
 */
function httpNode(wf, name, spec, extra) {
  const p = {
    method: spec.method || 'GET',
    url: spec.url,
  };
  const e = Object.assign({}, extra || {});
  if (spec.auth === 'google') {
    p.authentication = 'predefinedCredentialType';
    p.nodeCredentialType = 'googleOAuth2Api';
    e.credentials = cred('google');
  } else if (spec.auth === 'openai' || spec.auth === 'gemini') {
    // Header credentials: "Authorization: Bearer <key>" (OpenAI) or "x-goog-api-key: <key>" (Gemini).
    p.authentication = 'genericCredentialType';
    p.genericAuthType = 'httpHeaderAuth';
    e.credentials = cred(spec.auth);
  }
  if (spec.query && spec.query.length) {
    p.sendQuery = true;
    p.queryParameters = { parameters: spec.query.map(([n, v]) => ({ name: n, value: v })) };
  }
  if (spec.jsonBody) {
    p.sendBody = true;
    p.specifyBody = 'json';
    p.jsonBody = spec.jsonBody;
  }
  const options = { timeout: spec.timeout || 30000 };
  if (spec.paginateToken) {
    options.pagination = {
      pagination: {
        paginationMode: 'updateAParameterInEachRequest',
        parameters: { parameters: [{ type: 'qs', name: spec.paginateToken, value: '={{ $response.body.nextPageToken }}' }] },
        paginationCompleteWhen: 'other',
        completeExpression: '={{ !$response.body.nextPageToken }}',
        limitPagesFetched: true,
        maxRequests: spec.maxPages || 50,
        requestInterval: 100,
      },
    };
  }
  p.options = options;
  return wf.add(name, 'n8n-nodes-base.httpRequest', spec.version || 4.2, p,
    Object.assign({ retryOnFail: true, maxTries: 3, waitBetweenTries: 5000 }, e));
}

function ifNode(wf, name, expression, extra) {
  return wf.add(name, 'n8n-nodes-base.if', 2.2, {
    conditions: {
      options: { caseSensitive: true, leftValue: '', typeValidation: 'loose', version: 2 },
      conditions: [{
        id: uuid(`${wf.id}:${name}:cond`),
        leftValue: expression,
        rightValue: '',
        operator: { type: 'boolean', operation: 'true', singleValue: true },
      }],
      combinator: 'and',
    },
    options: {},
  }, extra);
}

function executeNode(wf, name, targetKey, extra) {
  return wf.add(name, 'n8n-nodes-base.executeWorkflow', 1.2, {
    source: 'database',
    workflowId: { __rl: true, mode: 'id', value: WORKFLOW_IDS[targetKey] },
    mode: 'once',
    options: { waitForSubWorkflow: true },
  }, Object.assign({ alwaysOutputData: true }, extra || {}));
}

function calledTrigger(wf, name, extra) {
  return wf.add(name, 'n8n-nodes-base.executeWorkflowTrigger', 1.1, { inputSource: 'passthrough' }, extra);
}

function scheduleNode(wf, name, rule, extra) {
  return wf.add(name, 'n8n-nodes-base.scheduleTrigger', 1.2, { rule: { interval: [rule] } }, extra);
}

function telegramSend(wf, name, withDetailsButton, extra) {
  const p = {
    resource: 'message',
    operation: 'sendMessage',
    chatId: '={{ $json.chat_id }}',
    text: '={{ $json.text }}',
    additionalFields: { appendAttribution: false, parse_mode: 'HTML', disable_web_page_preview: true },
  };
  if (withDetailsButton) {
    p.replyMarkup = 'inlineKeyboard';
    p.inlineKeyboard = {
      rows: [{ row: { buttons: [{ text: 'ℹ️ التفاصيل', additionalFields: { callback_data: '={{ $json.details_callback }}' } }] } }],
    };
  }
  return wf.add(name, 'n8n-nodes-base.telegram', 1.2, p, Object.assign({
    credentials: cred('telegram'), retryOnFail: true, maxTries: 3, waitBetweenTries: 3000, onError: 'continueRegularOutput',
  }, extra || {}));
}

function stickyNote(wf, name, content, col, row, width, height) {
  return wf.add(name, 'n8n-nodes-base.stickyNote', 1, { content, width: width || 480, height: height || 260, color: 7 },
    { col, row });
}

module.exports = {
  CREDENTIALS, WORKFLOW_IDS, Workflow, uuid, cred,
  codeNode, pgNode, httpNode, ifNode, executeNode, calledTrigger, scheduleNode, telegramSend, stickyNote,
};
