/**
 * Request-parameter rules for OpenAI reasoning models (GPT-5 and later, the
 * o-series), shared by every path that sends an OpenAI model id to Chat
 * Completions or the Responses API, directly or through OpenRouter.
 *
 * Source: OpenAI's GPT-6 migration guide and the model pages under
 * developers.openai.com/api/docs/models (checked 2026-12-31). Reasoning models
 * reject temperature, top_p and logprobs unless the reasoning effort is
 * "none"; Tagvico simply omits them for these models.
 */

/** Model id without a routing prefix such as `openai/` (OpenRouter). */
export function bareModelId(model: unknown): string {
  return (String(model || '').split('/').at(-1) || '').toLowerCase();
}

export function isOpenAIReasoningModel(model: unknown): boolean {
  const id = bareModelId(model);
  if (/^o\d/.test(id)) return true;
  return /^gpt-(?:[5-9]|\d{2,})(?:[.-]|$)/.test(id) && !id.startsWith('gpt-5-chat');
}

/** GPT-6 and later share one set of effort values. */
export function isGpt6Model(model: unknown): boolean {
  return /^gpt-(?:[6-9]|\d{2,})(?:[.-]|$)/.test(bareModelId(model));
}

/**
 * The GPT-6 models whose pages list the effort "none". GPT-6.1 Sol, GPT-6.2 Sol
 * and every Astra reject it, so an unknown newer model is treated the same way.
 */
export function acceptsNoReasoning(model: unknown): boolean {
  return !isGpt6Model(model) || /^gpt-6(?:-luna|-sol|\.1-terra)(?:-|$)/.test(bareModelId(model));
}

/**
 * Maps Tagvico's provider-neutral AI_REASONING_EFFORT onto a value the model
 * accepts, or undefined for "auto" (let the provider default apply).
 * "minimal" and Tagvico's "ultra" are not GPT-6 values, and most GPT-6 models
 * cannot skip reasoning. Other models receive the configured value unchanged.
 */
export function openAIReasoningEffort(model: unknown, effort: unknown): string | undefined {
  const value = String(effort || 'auto');
  if (value === 'auto') return undefined;
  if (!isGpt6Model(model)) return value;
  if (value === 'minimal') return 'low';
  if (value === 'ultra') return 'max';
  if (value === 'none' && !acceptsNoReasoning(model)) return 'low';
  return value;
}

/**
 * Effort for a Chat Completions request that carries tools. GPT-6 Luna and Sol
 * accept tools there only at "none"; earlier reasoning models accept "low".
 */
export function chatCompletionsToolReasoningEffort(model: unknown): 'none' | 'low' {
  return isGpt6Model(model) && acceptsNoReasoning(model) ? 'none' : 'low';
}

/** From GPT-6.1 on, OpenAI accepts tools only on the Responses API. */
export function toolsNeedResponsesApi(model: unknown): boolean {
  return isGpt6Model(model) && !/^gpt-6-(?:luna|sol)(?:-|$)/.test(bareModelId(model));
}

/**
 * Provider options for the AI SDK's OpenAI Responses model, shared by the API
 * key path and the ChatGPT plan. The pinned @ai-sdk/openai predates GPT-6 and
 * would treat it as a non-reasoning model, dropping the effort and passing
 * temperature on, so GPT-6 is forced to reasoning. The plan never stores
 * responses; with `store: false` the SDK asks for encrypted reasoning items so
 * a tool loop can carry them between steps.
 */
export function openAIResponsesProviderOptions(model: unknown, effort: unknown, plan = false) {
  const reasoningEffort = openAIReasoningEffort(model, effort);
  return {
    // AI SDK 7 asks for detailed reasoning summaries whenever an effort is set.
    // Tagvico does not show reasoning, so it keeps them off.
    ...(reasoningEffort ? { reasoningEffort, reasoningSummary: null } : {}),
    ...(isGpt6Model(model) ? { forceReasoning: true } : {}),
    ...(plan ? { store: false } : {})
  };
}
