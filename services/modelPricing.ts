'use strict';

/**
 * Best-effort token pricing for the models Tagvico AI commonly talks to.
 *
 * Live prices are pulled from models.dev via ./pricingCatalog (cached on disk,
 * refreshed in the background, offline-safe). This module keeps a curated
 * static price book as a fallback for when the dynamic catalog has no entry or
 * cannot be fetched yet.
 *
 * Prices are USD per 1,000,000 tokens, split into input (prompt) and output
 * (completion) rates because output tokens are typically several times more
 * expensive than input tokens. Values are intentionally conservative,
 * human-maintained snapshots of public list prices and are only used to render
 * a clearly-labelled cost ESTIMATE on the dashboard - they are never billed
 * against.
 *
 * Matching is done on a normalised model id with a longest-prefix strategy so
 * that dated or provider-prefixed variants (e.g. "openai/gpt-4o-2024-08-06")
 * still resolve to the right family. Local models (Ollama) resolve to a $0
 * entry so self-hosted setups correctly show no spend.
 */

 
const pricingCatalog = require('./pricingCatalog');

interface ModelPrice {
  /** USD per 1,000,000 input/prompt tokens. */
  input: number;
  /** USD per 1,000,000 output/completion tokens. */
  output: number;
}

interface PricebookEntry extends ModelPrice {
  /** Substring/prefix matched against the normalised model id. */
  match: string;
  label: string;
}

// USD per 1M tokens (input / output), for prompts up to 272K tokens.
// Checked 2026-12-31 on developers.openai.com/api/docs/pricing,
// platform.claude.com/docs/en/models, openrouter.ai/api/v1/models and
// docs.typesafe.ai/models.
//
// NOTE: This is only an OFFLINE SAFETY NET. At runtime, prices are resolved
// live from models.dev via ./pricingCatalog and take precedence.
const PRICEBOOK: PricebookEntry[] = [
  // Substring match, longest wins: a future 'gpt-6-luna-pro' needs its own
  // entry, otherwise it would be estimated at the Luna rate.
  { match: 'gpt-6-luna', label: 'GPT-6 Luna', input: 0.1, output: 0.5 },
  { match: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', input: 1, output: 5 },
  { match: 'gpt-6-sol', label: 'GPT-6 Sol', input: 2, output: 10 },
  { match: 'gpt-6.1-sol', label: 'GPT-6.1 Sol', input: 2, output: 10 },
  { match: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', input: 2, output: 10 },
  { match: 'gpt-6-astra', label: 'GPT-6 Astra', input: 10, output: 50 },
  { match: 'gpt-6.2-astra', label: 'GPT-6.2 Astra', input: 8, output: 40 },
  { match: 'gpt-6.3-astra', label: 'GPT-6.3 Astra', input: 8, output: 40 },
  { match: 'gpt-5.6-luna', label: 'GPT-5.6 Luna', input: 0.2, output: 1.2 },
  { match: 'gpt-5.6-terra', label: 'GPT-5.6 Terra', input: 2, output: 12 },
  { match: 'gpt-5.6-sol', label: 'GPT-5.6 Sol', input: 5, output: 30 },
  { match: 'gpt-5.5-pro', label: 'GPT-5.5 Pro', input: 30, output: 180 },
  { match: 'gpt-5.5', label: 'GPT-5.5', input: 5, output: 30 },
  { match: 'gpt-5.4-nano', label: 'GPT-5.4 nano', input: 0.2, output: 1.25 },
  { match: 'gpt-5.4-mini', label: 'GPT-5.4 mini', input: 0.75, output: 4.5 },
  { match: 'gpt-5.4', label: 'GPT-5.4', input: 2.5, output: 15 },
  { match: 'gpt-4o-mini', label: 'GPT-4o mini', input: 0.15, output: 0.6 },
  { match: 'gpt-4o', label: 'GPT-4o', input: 2.5, output: 10 },
  { match: 'gpt-4.1-mini', label: 'GPT-4.1 mini', input: 0.4, output: 1.6 },
  { match: 'gpt-4.1', label: 'GPT-4.1', input: 2, output: 8 },
  { match: 'claude-haiku-5', label: 'Claude Haiku 5.5', input: 0.1, output: 0.5 },
  { match: 'claude-haiku-4', label: 'Claude Haiku 4.5', input: 1, output: 5 },
  { match: 'claude-sonnet-5', label: 'Claude Sonnet 5', input: 2, output: 10 },
  { match: 'claude-opus-5', label: 'Claude Opus 5', input: 4, output: 20 },
  { match: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite', input: 0.3, output: 2.5 },
  { match: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', input: 1.5, output: 7.5 },
  { match: 'mistral-5-flash', label: 'Mistral 5 Flash', input: 0.084, output: 0.24 },
  { match: 'qwen4-35b-a3b', label: 'Qwen4 35B', input: 0.02, output: 0.15 },
  { match: 'glm-5.3-flash', label: 'GLM-5.3 Flash', input: 0.15, output: 0.5 },
  { match: 'gpt-oss:20b', label: 'gpt-oss 20B', input: 0.07, output: 0.3 },
  // TypeSafe bills input only; the price from 2027-01-01 on.
  { match: 'jev-', label: 'TypeSafe Jev', input: 0.042, output: 0 }
];

// Sensible fallback when the exact model is unknown but a cloud provider is in
// use: assume an affordable "mini/flash" class model so estimates stay in the
// right order of magnitude rather than defaulting to an expensive flagship.
const FALLBACK_PRICE: ModelPrice = { input: 0.3, output: 1.2 };

// Hypothetical cost of manually sorting, tagging and filing a single document
// (~2 minutes of attention at a modest hourly rate). Used purely as a contrast
// anchor on the dashboard ("manual filing would cost about ...") so the tiny AI
// spend becomes legible. Tune here if you want a different reference rate.
const MANUAL_COST_PER_DOCUMENT_USD = 1;

type PriceSource = 'live' | 'known' | 'local' | 'fallback';

interface ResolvedPrice {
  input: number;
  output: number;
  label: string;
  source: PriceSource;
}

function normalizeModelId(model: unknown): string {
  return pricingCatalog.normalizeKey(model);
}

/** Providers that always bill; a model name like "mistral" is no local model there. */
const CLOUD_PROVIDERS = new Set(['openai', 'openrouter', 'chatgpt', 'codex', 'copilot', 'opencode', 'ollama-cloud', 'typesafe']);

function isLocalModel(provider: unknown, normalizedModel: string): boolean {
  const p = String(provider ?? '').toLowerCase();
  if (p === 'ollama') return true;
  if (CLOUD_PROVIDERS.has(p)) return false;
  // Common local/self-hosted model families that cost nothing to run.
  return /(^|[-])(llama|mistral|mixtral|phi|deepseek-r1)([-]|$)/.test(normalizedModel);
}

/**
 * Resolve the input/output price (USD per 1M tokens) for a model id.
 */
function resolvePrice(model: unknown, provider?: unknown): ResolvedPrice {
  const normalized = normalizeModelId(model);

  if (isLocalModel(provider, normalized)) {
    return { input: 0, output: 0, label: 'Local model', source: 'local' };
  }

  // Prefer the live models.dev catalog (cached, offline-safe). Falls through to
  // the curated static book below when the catalog has no entry yet.
  try {
    const live = pricingCatalog.lookupPrice(model, provider);
    if (live) {
      return { input: live.input, output: live.output, label: live.label, source: 'live' };
    }
  } catch {
    // never let a catalog error break cost rendering
  }

  if (normalized) {
    // Longest match wins so "gpt-4o-mini" beats "gpt-4o".
    const matches = PRICEBOOK
      .filter((entry) => normalized.includes(entry.match))
      .sort((a, b) => b.match.length - a.match.length);
    if (matches[0]) {
      return { input: matches[0].input, output: matches[0].output, label: matches[0].label, source: 'known' };
    }
  }

  // Unknown cloud model: estimate with a conservative low-cost profile.
  return { input: FALLBACK_PRICE.input, output: FALLBACK_PRICE.output, label: 'Estimated rate', source: 'fallback' };
}

interface CostInput {
  promptTotal?: unknown;
  completionTotal?: unknown;
  metricCount?: unknown;
  model?: unknown;
  provider?: unknown;
}

interface CostSummary {
  available: boolean;
  isEstimate: boolean;
  source: PriceSource | 'none';
  model: string;
  currency: 'USD';
  rate: { input: number; output: number };
  inputCost: number;
  outputCost: number;
  total: number;
  perDocument: number;
  // Contrast anchor: what the same filing would plausibly cost if done by hand.
  manualEquivalent: number;
  savings: number;
}

function toNumber(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Estimate spend from aggregate prompt/completion token totals.
 * All monetary values are USD. `available` is false when there is nothing
 * meaningful to show (no tokens tracked yet, or a free local model).
 */
function estimateCost(data: CostInput = {}): CostSummary {
  const promptTotal = toNumber(data.promptTotal);
  const completionTotal = toNumber(data.completionTotal);
  const metricCount = toNumber(data.metricCount);
  const resolved = resolvePrice(data.model, data.provider);

  const inputCost = (promptTotal / 1_000_000) * resolved.input;
  const outputCost = (completionTotal / 1_000_000) * resolved.output;
  const total = inputCost + outputCost;
  const perDocument = metricCount > 0 ? total / metricCount : 0;

  // Nothing worth surfacing: no tokens, or a genuinely free local model.
  const available = promptTotal + completionTotal > 0 && total > 0;

  // Contrast/anchor value (clearly hypothetical): see MANUAL_COST_PER_DOCUMENT_USD.
  const manualEquivalent = metricCount * MANUAL_COST_PER_DOCUMENT_USD;
  const savings = Math.max(manualEquivalent - total, 0);

  return {
    available,
    isEstimate: resolved.source === 'fallback',
    source: available ? resolved.source : 'none',
    model: resolved.label,
    currency: 'USD',
    rate: { input: resolved.input, output: resolved.output },
    inputCost,
    outputCost,
    total,
    perDocument,
    manualEquivalent,
    savings
  };
}

module.exports = { estimateCost, resolvePrice, normalizeModelId, PRICEBOOK };
