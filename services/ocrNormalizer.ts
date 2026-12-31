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

/**
 * Parse a Swiss / French / German formatted currency string into a
 * Number. Returns null when the input can't be parsed.
 *
 *   "CHF 1'234.50" -> 1234.5
 *   "EUR 12,34"    -> 12.34
 *   "1.234,56"     -> 1234.56
 *   "12.34"        -> 12.34
 */
function parseCurrencyAmount(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  // Strip currency letters and the apostrophe-style thousand separator.
  const cleaned = value
    .replace(/[A-Za-z₠-⃏]/g, '')
    .replace(/[\s']/g, '');
  if (cleaned === '') return null;

  // If the cleaned string has both "." and "," the last one is the
  // decimal mark; the other is the thousand separator.
  const lastDot = cleaned.lastIndexOf('.');
  const lastComma = cleaned.lastIndexOf(',');
  let normalized;
  if (lastDot !== -1 && lastComma !== -1) {
    normalized = lastDot > lastComma ? cleaned.replace(/,/g, '') : cleaned.replace(/\./g, '').replace(',', '.');
  } else {
    // Only one kind of mark. Money has no third decimal, so "1.234" and
    // "1,234,567" are thousands and "12,34" is a decimal.
    normalized = /^[-+]?[1-9]\d{0,2}([.,]\d{3})+$/.test(cleaned)
      ? cleaned.replace(/[.,]/g, '')
      : cleaned.replace(',', '.');
  }
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Parse a German, French or English date string. Recognised formats:
 *   - "12. März 2026", "12 mars 2026", "31st August 2026"
 *   - "March 12, 2026", and "August 2026" as the first of that month
 *   - "12.03.2026", "12/03/2026" (day first)
 *   - "2026-03-12", with or without a time
 * Returns an ISO 8601 date string (YYYY-MM-DD), or null for anything else. It
 * never guesses: a wrong date in the archive is worse than none.
 */
function parseLocalizedDate(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();

  const dayFirst = /^(\d{1,2})(?:\.|st|nd|rd|th|er)?\s+(\p{L}+)\.?,?\s+(\d{4})$/u.exec(text);
  if (dayFirst) return formatIsoDate(Number(dayFirst[3]), monthNumber(dayFirst[2]), Number(dayFirst[1]));

  const monthFirst = /^(\p{L}+)\.?(?:\s+(\d{1,2})(?:st|nd|rd|th)?,?)?\s+(\d{4})$/u.exec(text);
  if (monthFirst) return formatIsoDate(Number(monthFirst[3]), monthNumber(monthFirst[1]), Number(monthFirst[2] || 1));

  const numeric = /^(\d{1,2})[.\-/](\d{1,2})[.\-/](\d{4})$/.exec(text);
  if (numeric) {
    const [first, second, year] = numeric.slice(1).map(Number);
    // Only an American date has a second number above twelve.
    return second > 12 ? formatIsoDate(year, first, second) : formatIsoDate(year, second, first);
  }

  // The written day counts, whatever the time zone of this machine.
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/.exec(text);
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
  parseLocalizedDate
};
