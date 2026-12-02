-- 004: multi-provider AI (Google Gemini or OpenAI). Applied once.
--
-- * ai.provider: 'gemini' (default) or 'openai'. Exactly one provider is used; no automatic fallback.
-- * ai.gemini_model / ai.openai_model replace the single OpenAI-only ai.model. A custom ai.model set
--   by an earlier install is carried over to ai.openai_model. The old shipped default (gpt-4o-mini,
--   deprecated by OpenAI with shutdown on 2027-01-14) is replaced by the new default.
-- * ai.enabled is left exactly as it was (default false). Stored data is not touched.
-- * max_output_tokens is raised to 2000 when it is still the old 700 default, because reasoning
--   tokens of current models count against the output budget.
-- * api.gemini_base is added next to the existing base URLs.

UPDATE aswan.system_config
SET value = (value - 'model')
  || jsonb_build_object(
       'provider', coalesce(value->>'provider', 'gemini'),
       'gemini_model', coalesce(value->>'gemini_model', 'gemini-3.5-flash-lite'),
       'openai_model', coalesce(value->>'openai_model',
                                CASE WHEN coalesce(value->>'model', 'gpt-4o-mini') = 'gpt-4o-mini' THEN 'gpt-6-luna'
                                     ELSE value->>'model' END),
       'max_output_tokens', CASE WHEN coalesce((value->>'max_output_tokens')::int, 700) <= 700 THEN 2000
                                 ELSE (value->>'max_output_tokens')::int END),
    description = 'AI summarization options (provider: gemini or openai)',
    updated_at = now()
WHERE key = 'ai';

UPDATE aswan.system_config
SET value = jsonb_build_object('gemini_base', 'https://generativelanguage.googleapis.com') || value,
    updated_at = now()
WHERE key = 'api' AND NOT value ? 'gemini_base';
