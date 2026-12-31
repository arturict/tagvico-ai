// services/customFieldsService.ts
//
// Discovers the custom fields defined in the connected Paperless-ngx instance.
// The list goes into the AI prompt, so the model knows which fields exist and
// what they hold, and is used to turn the model's text into the exact form
// Paperless accepts. Paperless rejects a whole update when one custom field has
// the wrong form, so a value that cannot be converted is left out.

import { boundToken, currentConnection } from './paperlessConnection';
import { createPaperlessClient } from './paperlessHttp';
import { errorText as errorMessage } from './safeError';

const { parseMoney, parseLocalizedDate, parseNumber } = require('./ocrNormalizer');

interface RawCustomField {
  id?: string | number;
  name?: string;
  data_type?: string;
  dataType?: string;
  extra_data?: { select_options?: unknown[]; default_currency?: unknown };
}
interface CustomField {
  id?: string | number;
  name: string;
  type: string;
  allowed_values?: string[];
  currency?: string;
  /** Select fields store the id of an option, not its label. */
  options?: Array<{ id: string; label: string }>;
}
interface ModelFieldValue { field_name?: unknown; name?: unknown; value?: unknown }
interface StoredField { field: number | string; value: unknown }
type Converted = { value: unknown } | { reason: string };

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_TEXT_LENGTH = 128;
const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const VALID_DATA_TYPES = new Set([
  'string',
  'longtext',
  'integer',
  'float',
  'boolean',
  'date',
  'url',
  'monetary',
  'documentlink',
  'select'
]);

let cache: { fetchedAt: number; url: string | null; token: string | null; fields: CustomField[] } = {
  fetchedAt: 0,
  url: null,
  token: null,
  fields: []
};

function normalizeField(raw: unknown): CustomField | null {
  if (!raw || typeof raw !== 'object') return null;

  const field = raw as RawCustomField;

  const dataType = String(field.data_type || field.dataType || 'string').toLowerCase();
  const normalizedType = VALID_DATA_TYPES.has(dataType) ? dataType : 'string';

  const out: CustomField = {
    id: field.id,
    name: String(field.name ?? ''),
    type: normalizedType
  };

  // Since API version 7 an option is { id, label }; before that it was a string.
  if (Array.isArray(field.extra_data?.select_options)) {
    out.options = field.extra_data.select_options.map((option) => {
      const { id, label } = (option || {}) as { id?: unknown; label?: unknown };
      return typeof option === 'object' ? { id: String(id), label: String(label) } : { id: String(option), label: String(option) };
    });
    out.allowed_values = out.options.map((option) => option.label);
  }

  // Currency hint for monetary fields — used by the test cases and by
  // any future locale-aware parsing.
  if (normalizedType === 'monetary' && field.extra_data?.default_currency) {
    out.currency = String(field.extra_data.default_currency);
  }

  return out;
}

/**
 * Return the list of custom fields known to the connected Paperless
 * instance. Cached in memory for 10 minutes; the cache key includes the
 * paperless URL + token so credential rotation invalidates it.
 *
 * @param {string} [paperlessUrl] - Override the configured API URL.
 * @param {string} [token] - Override the configured API token.
 * @returns {Promise<Array<{id, name, type, allowed_values?, currency?}>>}
 */
async function listFields(paperlessUrl?: string, token?: string): Promise<CustomField[]> {
  const connection = currentConnection();
  const url = paperlessUrl || connection.url;
  const tk = token || boundToken() || connection.token;
  if (!url || !tk) return [];

  const now = Date.now();
  if (
    cache.url === url &&
    cache.token === tk &&
    now - cache.fetchedAt < CACHE_TTL_MS
  ) {
    return cache.fields;
  }

  const client = createPaperlessClient(url, tk, REQUEST_TIMEOUT_MS);
  const collected: CustomField[] = [];
  try {
    for (let page = 1; ; page += 1) {
      const { data } = await client.get('/custom_fields/', { params: { page, page_size: 250 } });
      if (!Array.isArray(data?.results)) throw new Error('unexpected answer');
      for (const raw of data.results) {
        const normalized = normalizeField(raw);
        if (normalized) collected.push(normalized);
      }
      if (!data.next) break;
    }
  } catch (error) {
    console.warn('[WARN] Failed to list custom fields:', errorMessage(error));
    return cache.url === url && cache.token === tk ? cache.fields : [];
  }

  cache = {
    fetchedAt: now,
    url,
    token: tk,
    fields: collected
  };
  return collected;
}

/**
 * Invalidate the in-memory cache. Useful for tests and for any future
 * "refresh" UI affordance.
 */
function invalidate() {
  cache = { fetchedAt: 0, url: null, token: null, fields: [] };
}

/**
 * Build a compact JSON block for inclusion in the LLM system prompt. The
 * shape is intentionally minimal: id, name, type, and the allowed values
 * for select fields. The model is expected to use field `name` to refer
 * to a field in its output.
 *
 * @param {Array<object>} fields
 * @returns {string} Pretty-printed JSON
 */
function formatForPrompt(fields: CustomField[]): string {
  const minimal = (fields || []).map((f) => {
    const entry: CustomField = { id: f.id, name: f.name, type: f.type };
    if (f.allowed_values && f.allowed_values.length) {
      entry.allowed_values = f.allowed_values;
    }
    if (f.currency) {
      entry.currency = f.currency;
    }
    return entry;
  });
  return JSON.stringify({ custom_fields: minimal }, null, 2);
}

const TRUE_WORDS = new Set(['true', 'yes', 'ja', 'oui', 'si', 'sì']);
const FALSE_WORDS = new Set(['false', 'no', 'nein', 'non']);

/**
 * Convert a value the model produced into what Paperless stores for this field
 * type, or say why that is not possible. The reason never contains the value,
 * because it is written to the log.
 */
function toPaperlessValue(field: CustomField | undefined, value: unknown): Converted {
  if (!field) return { reason: 'unknown field' };
  if (value === undefined) return { reason: 'missing value' };
  if (value === null) return { value: null };
  const text = typeof value === 'object' ? '' : String(value).trim();

  switch (field.type) {
    case 'integer':
      return /^-?\d+$/.test(text) && Math.abs(Number(text)) <= 2_147_483_647
        ? { value: Number(text) }
        : { reason: 'expected a whole number' };

    case 'float': {
      // A number type or a plain decimal says what it is; "1,234" does not.
      const [, sign, digits] = /^([-+]?)(.+)$/.exec(text) || [];
      const plain = typeof value === 'number' || /^\d+(\.\d+)?$/.test(digits) ? Number(digits) : null;
      const number = plain ?? parseNumber(digits || '') ?? (/^0,\d+$/.test(digits) ? Number(digits.replace(',', '.')) : null);
      return number !== null && Number.isFinite(number) ? { value: sign === '-' ? -number : number } : { reason: 'expected one number that can be read in only one way' };
    }

    case 'monetary': {
      const money = parseMoney(typeof value === 'number' ? value : text);
      return money ? { value: `${money.currency}${money.amount.toFixed(2)}` } : { reason: 'expected one amount, with a known currency or none, that can be read in only one way' };
    }

    case 'boolean': {
      const word = text.toLowerCase();
      if (TRUE_WORDS.has(word)) return { value: true };
      return FALSE_WORDS.has(word) ? { value: false } : { reason: 'expected true or false' };
    }

    case 'date': {
      const date = parseLocalizedDate(text);
      return date ? { value: date } : { reason: 'expected one complete date that can be read in only one way' };
    }

    case 'url':
      return URL.canParse(text) ? { value: text } : { reason: 'expected a web address' };

    case 'select': {
      const wanted = text.toLowerCase();
      const option = (field.options || []).find(({ id, label }) => label.toLowerCase() === wanted || id === text);
      return option ? { value: option.id } : { reason: 'not one of the options of this field' };
    }

    case 'documentlink': {
      const parts = Array.isArray(value) ? value.map(String) : text.split(',');
      const ids = parts.map((part) => part.trim());
      return ids.length && ids.every((id) => /^[1-9]\d*$/.test(id))
        ? { value: ids.map(Number) }
        : { reason: 'expected document ids' };
    }

    case 'longtext':
      return text ? { value: text } : { reason: 'expected text' };

    default:
      if (!text) return { reason: 'expected text' };
      return text.length <= MAX_TEXT_LENGTH ? { value: text } : { reason: `longer than ${MAX_TEXT_LENGTH} characters` };
  }
}

/** The suggested values that say something, each with its field name. */
function filledIn(suggested: unknown): Array<{ key: string; name: string; value: unknown }> {
  return Object.entries(suggested && typeof suggested === 'object' ? suggested : {}).flatMap(([key, raw]) => {
    if (!raw || typeof raw !== 'object') return [];
    const { field_name, name, value } = raw as ModelFieldValue;
    // Models leave fields they found nothing for empty. That is not a request
    // to clear a value somebody entered.
    if (value === null || value === undefined || String(value).trim() === '') return [];
    return [{ key, name: String(field_name || name || key).trim(), value }];
  });
}

/**
 * Parts the suggested values into those that fit their field and, as text for a
 * person, those that do not. Fields Paperless does not have stay out of both.
 */
async function checkSuggestions(suggested: unknown): Promise<{ usable: Record<string, unknown>; unusable: string[] }> {
  const known = new Map((await listFields()).map((field) => [field.name.toLowerCase(), field]));
  const usable: Record<string, unknown> = {};
  const unusable: string[] = [];
  for (const { key, name, value } of filledIn(suggested)) {
    const field = known.get(name.toLowerCase());
    const converted = field ? toPaperlessValue(field, value) : null;
    if (converted && 'reason' in converted) unusable.push(`${field?.name}: ${String(value).slice(0, 200)} (${converted.reason})`);
    // An unknown name may be a field added since the list was read.
    else usable[key] = { field_name: name, value };
  }
  return { usable, unusable };
}

interface SuggestedField extends StoredField { key: string; name: string; suggested: unknown }

/** The suggested values that fit their field, in the form Paperless stores them. */
async function convertSuggestions(suggested: unknown, findField: (name: string) => Promise<unknown>): Promise<SuggestedField[]> {
  const fields = new Map((await listFields()).map((field) => [field.name.toLowerCase(), field]));
  const converted: SuggestedField[] = [];
  for (const { key, name, value } of filledIn(suggested)) {
    const field = fields.get(name.toLowerCase()) || normalizeField(await findField(name));
    const result = toPaperlessValue(field || undefined, value);
    if ('reason' in result || !field?.id) {
      console.warn(`[WARN] ${field?.name ? `Custom field "${field.name}"` : 'A suggested custom field'} left out: ${'reason' in result ? result.reason : 'unknown field'}`);
      continue;
    }
    converted.push({ key, name, suggested: value, field: field.id, value: result.value });
  }
  return converted;
}

/**
 * The complete custom-field list for a Paperless update: the new values, then
 * every other value the document has. Paperless replaces the whole list, so
 * leaving out an existing value would delete it.
 */
function mergeValues(values: StoredField[], existing: StoredField[] = []): StoredField[] {
  const merged = new Map(values.map(({ field, value }) => [Number(field), { field, value }]));
  for (const current of existing) {
    if (!merged.has(Number(current.field))) merged.set(Number(current.field), current);
  }
  return [...merged.values()];
}

module.exports = {
  checkSuggestions,
  listFields,
  invalidate,
  formatForPrompt,
  normalizeField,
  toPaperlessValue,
  convertSuggestions,
  mergeValues
};
