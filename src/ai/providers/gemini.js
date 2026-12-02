'use strict';
/**
 * Google Gemini adapter (Gemini API generateContent with JSON output).
 *   POST {gemini_base}/v1beta/models/<model>:generateContent      x-goog-api-key: <GEMINI_API_KEY>
 * Only translates the provider-independent input/output; all policy lives in ../summarize.js.
 */

const ID = 'gemini';
const DEFAULT_MODEL = 'gemini-3.5-flash-lite';

/** Gemini's JSON-schema support is a subset; keep only widely supported keywords. */
function geminiSchema(schema) {
  if (Array.isArray(schema)) return schema.map(geminiSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === 'additionalProperties') continue; // enforced by our own validator instead
    out[k] = (k === 'properties')
      ? Object.fromEntries(Object.entries(v).map(([pk, pv]) => [pk, geminiSchema(pv)]))
      : geminiSchema(v);
  }
  return out;
}

/**
 * @param {{system: string, user: string, schema: object}} input provider-independent prompt
 * @param {{model: string, max_output_tokens: number, temperature: number}} opts
 */
function buildRequest(input, opts) {
  return {
    systemInstruction: { parts: [{ text: input.system }] },
    contents: [{ role: 'user', parts: [{ text: input.user }] }],
    generationConfig: {
      responseMimeType: 'application/json',
      responseJsonSchema: geminiSchema(input.schema),
      maxOutputTokens: opts.max_output_tokens,
      temperature: opts.temperature,
    },
  };
}

/** Path appended to the configured base URL. The model id is validated before it gets here. */
function path(model) {
  return `/v1beta/models/${model}:generateContent`;
}

function stripFence(s) {
  const m = /^\s*```(?:json)?\s*([\s\S]*?)\s*```\s*$/i.exec(s);
  return m ? m[1] : s;
}

/**
 * Extract the JSON object from a successful response body.
 * @returns {{ok: true, data: object} | {ok: false, error: string}}
 */
function parseResponse(body) {
  if (body && body.promptFeedback && body.promptFeedback.blockReason) return { ok: false, error: 'blocked' };
  const cand = body && Array.isArray(body.candidates) ? body.candidates[0] : null;
  if (!cand) return { ok: false, error: 'empty' };
  const reason = cand.finishReason || 'STOP';
  if (reason === 'MAX_TOKENS') return { ok: false, error: 'truncated' };
  if (reason !== 'STOP') return { ok: false, error: 'blocked' };
  const parts = cand.content && Array.isArray(cand.content.parts) ? cand.content.parts : [];
  const txt = parts.filter((p) => p && !p.thought && typeof p.text === 'string').map((p) => p.text).join('');
  if (!txt.trim()) return { ok: false, error: 'empty' };
  try {
    return { ok: true, data: JSON.parse(stripFence(txt)) };
  } catch (e) {
    return { ok: false, error: 'invalid_json' };
  }
}

module.exports = { ID, DEFAULT_MODEL, buildRequest, path, parseResponse, geminiSchema };
