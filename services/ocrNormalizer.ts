// services/ocrNormalizer.js
//
// Multilingual OCR normalization for Paperless-ngx DACH / French documents.
//
// The goal is *matching*, not transliteration. The original spelling is
// always preserved so any field we write back to Paperless still shows
// "Müller AG" (not "Mueller AG"). The normalized copy is used internally
// when we compare against tag/correspondent patterns, date strings, and
// amounts so that "Müller AG" and "Mueller AG" both match the same
// correspondent.
//
// Covers:
//   - de / de-CH: umlauts (ä, ö, ü) → ae, oe, ue; "ß" → "ss"
//   - fr / fr-CH: accented letters (é, è, ê, ë, à, â, ç, ï, î, ô, ù, û) →
//     unaccented ASCII
//   - Swiss currency "CHF 1'234.50" parses to 1234.5
//   - German date "12. März 2026" normalizes to "2026-03-12"
//
// The function is pure: it returns a `{ normalized, original }` pair so
// callers can choose which to use.

const DE_MONTHS = {
  januar: 1,
  februar: 2,
  maerz: 3,
  märz: 3,
  april: 4,
  mai: 5,
  juni: 6,
  juli: 7,
  august: 8,
  september: 9,
  oktober: 10,
  november: 11,
  dezember: 12
};

const FR_MONTHS = {
  janvier: 1,
  fevrier: 2,
  février: 2,
  mars: 3,
  avril: 4,
  mai: 5,
  juin: 6,
  juillet: 7,
  aout: 8,
  août: 8,
  septembre: 9,
  octobre: 10,
  novembre: 11,
  decembre: 12,
  décembre: 12
};

const EN_MONTHS = {
  january: 1,
  february: 2,
  march: 3,
  april: 4,
  may: 5,
  june: 6,
  july: 7,
  august: 8,
  september: 9,
  october: 10,
  november: 11,
  december: 12
};

const ALL_MONTHS: Record<string, number> = Object.assign({}, DE_MONTHS, FR_MONTHS, EN_MONTHS);

/** The month a word means, also when shortened: "Aug.", "Sept", "Dez". */
function monthNumber(word: string): number | null {
  const wanted = unaccent(word.toLowerCase());
  if (wanted.length < 3) return null;
  const months = new Set(Object.entries(ALL_MONTHS).filter(([name]) => unaccent(name).startsWith(wanted)).map(([, month]) => month));
  return months.size === 1 ? [...months][0] : null;
}

// German ASCII digraph replacements. Order matters: longest first so
// "ss" doesn't replace the "ss" produced by "ß" before we get a chance to.
const DE_DIGRAPHS = [
  ['ä', 'ae'],
  ['ö', 'oe'],
  ['ü', 'ue'],
  ['Ä', 'Ae'],
  ['Ö', 'Oe'],
  ['Ü', 'Ue'],
  ['ß', 'ss']
];

// French unaccenting (NFD + strip combining marks) is enough for our
// purposes — it covers é→e, è→e, ê→e, ë→e, à→a, â→a, ç→c, ï→i, î→i,
// ô→o, ù→u, û→u and their uppercase variants.
function unaccent(value: string): string {
  return value.normalize('NFD').replace(/[̀-ͯ]/g, '');
}

function normalizeGerman(value: unknown): string {
  let out = String(value);
  for (const [from, to] of DE_DIGRAPHS) {
    out = out.split(from).join(to);
  }
  return out;
}

function normalizeForLocale(value: unknown, locale?: string): string {
  const base = String(value || '');
  const loc = String(locale || '').toLowerCase();

  if (loc.startsWith('de')) {
    return normalizeGerman(base);
  }
  if (loc.startsWith('fr')) {
    return unaccent(base);
  }
  return base;
}

const CURRENCY = String.raw`(?:[A-Z]{3}|[€£$]|s?fr\.?|euros?|franken|francs?)`;
const MONEY = new RegExp(`^(?:(${CURRENCY})\\s*)?([-+]?)\\s*(\\d[\\d.,'’\\s]*?)(?:[.,][-–—]{1,2})?\\s*(${CURRENCY})?$`, 'iu');

/**
 * The value of a number written with separators, or null when it can be read
 * in two ways. A lone separator before three digits is such a case: "1.234" is
 * a thousand in Zurich and a fuel price in Berlin.
 */
function parseNumber(text: string): number | null {
  if (/^\d+([.,]\d{1,2})?$/.test(text)) return Number(text.replace(',', '.'));
  // Groups of three, all with the same separator, then at most two decimals
  // behind another one.
  const grouped = /^(\d{1,3})((['’\s.,])\d{3}(?:\3\d{3})*)(?:([.,])(\d{1,2}))?$/u.exec(text);
  if (!grouped) return null;
  const [, first, groups, separator, mark, decimals = '0'] = grouped;
  if (mark === separator || first.startsWith('0')) return null;
  if (!mark && '.,'.includes(separator) && groups.length === 4) return null;
  return Number(`${first}${groups.replace(/\D/g, '')}.${decimals}`);
}

/**
 * Parse one amount of money in the Swiss, German, French or English form.
 * The whole text has to be that amount: a range, two amounts or anything else
 * around it gives null, because picking a number out of it would be a guess.
 *
 *   "CHF 1'234.50" -> 1234.5     "EUR 12,34" -> 12.34
 *   "1.234,56"     -> 1234.56    "CHF 50.-"  -> 50
 */
function parseCurrencyAmount(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) && Number(value.toFixed(2)) === value ? value : null;
  if (typeof value !== 'string') return null;
  const match = MONEY.exec(value.trim());
  // "USD 10 EUR" names two currencies.
  if (!match || (match[1] && match[4])) return null;
  const amount = parseNumber(match[3].trim());
  return amount === null ? null : match[2] === '-' ? -amount : amount;
}

const TIME = String.raw`\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?\s?(?:Z|[+-]\d{2}:?\d{2})?`;
const ISO_DATE = new RegExp(`^(\\d{4})-(\\d{2})-(\\d{2})(?:[T ]${TIME})?$`);

/**
 * Parse a German, French or English date string. Recognised formats:
 *   - "12. März 2026", "12 mars 2026", "31st August 2026", "March 12, 2026"
 *   - "12.03.2026" (dots are only used with the day first)
 *   - "31/03/2026" and "03/31/2026", where only one reading is possible
 *   - "2026-03-12", with or without a time
 * Returns an ISO 8601 date string (YYYY-MM-DD), or null for anything else, such
 * as a range, "03/04/2026", or a month without a day. It never guesses: a
 * wrong date in the archive is worse than none.
 */
function parseLocalizedDate(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();

  const dayFirst = /^(\d{1,2})(?:\.|st|nd|rd|th|er)?\s+(\p{L}+)\.?,?\s+(\d{4})$/u.exec(text);
  if (dayFirst) return formatIsoDate(Number(dayFirst[3]), monthNumber(dayFirst[2]), Number(dayFirst[1]));

  const monthFirst = /^(\p{L}+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/u.exec(text);
  if (monthFirst) return formatIsoDate(Number(monthFirst[3]), monthNumber(monthFirst[1]), Number(monthFirst[2]));

  const dotted = /^(\d{1,2})\.\s?(\d{1,2})\.\s?(\d{4})$/.exec(text);
  if (dotted) return formatIsoDate(Number(dotted[3]), Number(dotted[2]), Number(dotted[1]));

  const numeric = /^(\d{1,2})([-/])(\d{1,2})\2(\d{4})$/.exec(text);
  if (numeric) {
    const [first, second, year] = [numeric[1], numeric[3], numeric[4]].map(Number);
    if (first !== second && first <= 12 && second <= 12) return null;
    return second > 12 ? formatIsoDate(year, first, second) : formatIsoDate(year, second, first);
  }

  // The written day counts, whatever the time zone of this machine.
  const iso = ISO_DATE.exec(text);
  return iso ? formatIsoDate(Number(iso[1]), Number(iso[2]), Number(iso[3])) : null;
}

function formatIsoDate(year: number, month: number | null, day: number): string | null {
  if (!month || !year) return null;
  const date = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  // An impossible day such as 31 February moves to another date.
  const parsed = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(date) ? date : null;
}

/**
 * Normalize text for matching purposes. Returns the original text
 * unchanged and a normalized copy suitable for substring / regex
 * matching against tags, correspondents, and custom field values.
 *
 * @param {string} text  - The OCR text.
 * @param {string} [locale] - Document locale (e.g. "de-CH", "de", "fr").
 * @returns {{ normalized: string, original: string }}
 */
function normalize(text: unknown, locale?: string): { normalized: string; original: string } {
  const original = String(text == null ? '' : text);
  return {
    original,
    normalized: normalizeForLocale(original, locale)
  };
}

module.exports = {
  normalize,
  normalizeForLocale,
  unaccent,
  normalizeGerman,
  parseCurrencyAmount,
  parseNumber,
  parseLocalizedDate
};
