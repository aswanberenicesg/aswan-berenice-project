'use strict';
/**
 * OpenAI adapter (Chat Completions with JSON-schema Structured Outputs).
 *   POST {openai_base}/v1/chat/completions      Authorization: Bearer <OPENAI_API_KEY>
 * Only translates the provider-independent input/output; all policy lives in ../summarize.js.
 */

const ID = 'openai';
const DEFAULT_MODEL = 'gpt-6-luna';

/**
 * @param {{system: string, user: string, schema: object}} input provider-independent prompt
 * @param {{model: string, max_output_tokens: number}} opts
 */
function buildRequest(input, opts) {
  return {
    model: opts.model,
    // max_completion_tokens (not max_tokens) and no temperature: accepted by current reasoning-capable
    // models as well as older ones. Reasoning tokens count against this budget.
    max_completion_tokens: opts.max_output_tokens,
    response_format: { type: 'json_schema', json_schema: { name: 'email_summary', strict: true, schema: input.schema } },
    messages: [
      { role: 'system', content: input.system },
      { role: 'user', content: input.user },
    ],
  };
}

/** Path appended to the configured base URL. */
function path() {
  return '/v1/chat/completions';
}

/**
 * Extract the JSON object from a successful response body.
 * @returns {{ok: true, data: object} | {ok: false, error: string}}
 */
function parseResponse(body) {
  const choice = body && Array.isArray(body.choices) ? body.choices[0] : null;
  const msg = choice && choice.message;
  if (!msg) return { ok: false, error: 'empty' };
  if (msg.refusal) return { ok: false, error: 'refusal' };
  if (choice.finish_reason === 'length') return { ok: false, error: 'truncated' };
  if (msg.content == null || msg.content === '') return { ok: false, error: 'empty' };
  if (typeof msg.content === 'object') return { ok: true, data: msg.content };
  try {
    return { ok: true, data: JSON.parse(msg.content) };
  } catch (e) {
    return { ok: false, error: 'invalid_json' };
  }
}

module.exports = { ID, DEFAULT_MODEL, buildRequest, path, parseResponse };
