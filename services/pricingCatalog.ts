'use strict';

/**
 * Dynamic token-pricing catalog.
 *
 * Fetches an up-to-date, provider-wide price list from models.dev
 * (https://models.dev/api.json) and caches it on disk under `data/` with a
 * TTL. Lookups are synchronous and read from the in-memory cache, so the
 * dashboard render never blocks on the network. Refreshes happen in the
 * background, and everything degrades gracefully when offline: if no cache
 * exists yet, lookups simply return null and the caller falls back to the
 * curated static price book in modelPricing.ts.
 *
 * models.dev shape (per provider):
 *   { [providerId]: { models: { [modelId]: { name, cost: { input, output } } } } }
 * where cost.input / cost.output are USD per 1,000,000 tokens.
 */

import fs from 'fs';
import path from 'path';
import https from 'https';
import { resolveDataDirectory } from './dataDirectory';
import { errorText as errorMessage } from './safeError';

interface CatalogEntry {
  input: number;
  output: number;
  label: string;
}

interface CatalogFile {
  fetchedAt: number;
  source: string;
  // keyed by normalised model id (no provider prefix)
  models: Record<string, CatalogEntry>;
  /** What each provider Tagvico supports charges, by its own model id. */
  providers?: Record<string, Record<string, CatalogEntry>>;
}

/** Tagvico provider id -> models.dev provider id. */
const PROVIDER_KEYS: Record<string, string> = {
  openai: 'openai',
  // A plan is not billed per token; the API price shows what the usage is worth.
  chatgpt: 'openai',
  codex: 'openai',
  copilot: 'github-copilot',
  openrouter: 'openrouter',
  opencode: 'opencode-go',
  'ollama-cloud': 'ollama-cloud'
};
/** For a model without a provider match, its maker's price counts first. */
const MAKERS = new Set(['openai', 'anthropic', 'google', 'mistral', 'deepseek', 'xai', 'alibaba', 'moonshotai', 'zai', 'minimax']);

const SOURCE_URL = 'https://models.dev/api.json';
const CACHE_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
const FETCH_TIMEOUT_MS = 8000;
// Hard ceiling on the response body so a misbehaving/hijacked endpoint cannot
// stream unbounded data into memory. The real payload is ~3 MB today.
const MAX_RESPONSE_BYTES = 15 * 1024 * 1024; // 15 MB

const dataDir = resolveDataDirectory();
const cachePath = path.join(dataDir, 'model-pricing-cache.json');

let memoryCache: CatalogFile | null = null;
let refreshing = false;

function normalizeKey(modelId: unknown): string {
  return String(modelId ?? '')
    .toLowerCase()
    .trim()
    // "openai/gpt-6-luna" -> "gpt-6-luna"
    .replace(/^~?[a-z0-9.-]+\//, '')
    // Router variants such as ":free". An Ollama tag such as ":20b" stays.
    .replace(/:(?:free|batch|nitro|floor|online|extended|exacto|thinking|beta|tee)$/, '');
}

// The model label surfaces on the dashboard inside a raw HTML string, and on
// the live path it originates from a third-party API (models.dev). Strip any
// angle brackets/quotes so a malformed or hostile label can never inject markup.
function sanitizeLabel(value: unknown, fallback: string): string {
  const text = String(value ?? '').replace(/[<>"'`]/g, '').trim();
  return text || fallback;
}

function toPrice(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : NaN;
}

type Catalog = Pick<CatalogFile, 'models'> & { providers: NonNullable<CatalogFile['providers']> };

/** Reduces the models.dev document to the prices Tagvico looks up. */
function buildCatalog(raw: unknown): Catalog {
  const models: Record<string, CatalogEntry & { maker?: boolean }> = {};
  const providers: Catalog['providers'] = {};
  const wanted = new Set(Object.values(PROVIDER_KEYS));

  for (const [providerId, provider] of Object.entries((raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>)) {
    const providerModels = (provider as { models?: unknown })?.models;
    if (!providerModels || typeof providerModels !== 'object') continue;

    for (const [modelId, model] of Object.entries(providerModels as Record<string, unknown>)) {
      const { cost, name } = (model || {}) as { cost?: { input?: unknown; output?: unknown }; name?: unknown };
      if (!cost) continue;
      const input = toPrice(cost.input);
      const output = toPrice(cost.output);
      if (!Number.isFinite(input) || !Number.isFinite(output)) continue;
      const entry = { input, output, label: sanitizeLabel(name || modelId, modelId) };
      if (wanted.has(providerId)) (providers[providerId] ||= {})[modelId.toLowerCase()] = entry;

      // Free resellers and trial listings say nothing about the usual price.
      const key = normalizeKey(modelId);
      if (!key || input + output === 0) continue;
      const maker = MAKERS.has(providerId);
      const existing = models[key];
      if (!existing || (maker && !existing.maker) || (maker === Boolean(existing.maker) && input < existing.input)) {
        models[key] = { ...entry, ...(maker ? { maker } : {}) };
      }
    }
  }
  return {
    models: Object.fromEntries(Object.entries(models).map(([key, { input, output, label }]) => [key, { input, output, label }])),
    providers
  };
}

function readDiskCache(): CatalogFile | null {
  try {
    if (!fs.existsSync(cachePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as CatalogFile;
    if (parsed && parsed.models && typeof parsed.models === 'object') return parsed;
  } catch {
    // corrupt cache is ignored; a refresh will rewrite it
  }
  return null;
}

function writeDiskCache(file: CatalogFile): void {
  try {
    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(cachePath, JSON.stringify(file), 'utf8');
  } catch {
    // best-effort; failing to persist just means we refetch next boot
  }
}

function fetchRaw(url: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const request = https.get(url, { headers: { accept: 'application/json' } }, (response) => {
      if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
        response.resume();
        reject(new Error(`Unexpected status ${response.statusCode}`));
        return;
      }
      let body = '';
      response.setEncoding('utf8');
      let bytes = 0;
      response.on('data', (chunk) => {
        bytes += Buffer.byteLength(chunk, 'utf8');
        if (bytes > MAX_RESPONSE_BYTES) {
          request.destroy(new Error('Pricing response exceeded size limit'));
          return;
        }
        body += chunk;
      });
      response.on('end', () => {
        try { resolve(JSON.parse(body)); }
        catch (error) { reject(error); }
      });
    });
    request.on('error', reject);
    request.setTimeout(FETCH_TIMEOUT_MS, () => request.destroy(new Error('Pricing fetch timed out')));
  });
}

/**
 * Refresh the catalog from models.dev in the background. Never throws; on any
 * failure it silently keeps the existing cache (or none).
 */
async function refresh(): Promise<void> {
  if (refreshing) return;
  refreshing = true;
  try {
    const raw = await fetchRaw(SOURCE_URL);
    const { models, providers } = buildCatalog(raw);
    if (Object.keys(models).length > 0) {
      const file: CatalogFile = { fetchedAt: Date.now(), source: SOURCE_URL, models, providers };
      memoryCache = file;
      writeDiskCache(file);
      console.log(`[INFO] Model pricing catalog refreshed from models.dev (${Object.keys(models).length} models)`);
    }
  } catch (error) {
    const message = errorMessage(error);
    console.warn(`[WARNING] Could not refresh model pricing from models.dev; using cached/static prices: ${message}`);
  } finally {
    refreshing = false;
  }
}

function ensureLoaded(): CatalogFile | null {
  if (!memoryCache) memoryCache = readDiskCache();
  // A cache written by an older version has no provider prices yet.
  const stale = !memoryCache?.providers || Date.now() - memoryCache.fetchedAt > CACHE_TTL_MS;
  if (stale) {
    // Fire-and-forget; current request uses whatever cache we already have.
    void refresh();
  }
  return memoryCache;
}

/**
 * Synchronous price lookup: first what this provider charges, then the usual
 * price of the model. Returns null when the dynamic catalog has no entry
 * (caller should fall back to the static book).
 */
function lookupPrice(modelId: unknown, provider?: unknown): { input: number; output: number; label: string } | null {
  const catalog = ensureLoaded();
  if (!catalog) return null;
  const offered = catalog.providers?.[PROVIDER_KEYS[String(provider ?? '').toLowerCase()]];
  const id = String(modelId ?? '').toLowerCase().trim();
  const own = offered?.[id] || offered?.[id.replace(/[-:]cloud$/, '')] || offered?.[id.replace(/-\d{4}-\d{2}-\d{2}$/, '')];
  if (own) return { ...own };
  const key = normalizeKey(String(modelId ?? ''));
  if (!key) return null;

  const exact = catalog.models[key];
  if (exact) return { ...exact };

  // Fall back to the longest catalog key that the model id contains, so dated
  // aliases (e.g. "gpt-5.4-mini-2026-03-17") still resolve to their family.
  let best: CatalogEntry | null = null;
  let bestLen = 0;
  for (const [catalogKey, entry] of Object.entries(catalog.models)) {
    if (catalogKey.length > bestLen && key.includes(catalogKey)) {
      best = entry;
      bestLen = catalogKey.length;
    }
  }
  return best ? { ...best } : null;
}

/** Kick off an initial background refresh at startup. */
function warmUp(): void {
  ensureLoaded();
}

module.exports = { lookupPrice, refresh, warmUp, normalizeKey, buildCatalog };
