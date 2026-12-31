// services/filingRules.ts
//
// The rules every way into Tagvico shares: scans, webhooks, the manual page,
// the bots and the review queue. Whether Tagvico may write by itself is in
// writeMode.ts, and whether an answer is certain enough in confidenceGuard.ts.

import { bindPaperless, currentConnection } from './paperlessConnection';
import { createPaperlessClient } from './paperlessHttp';
import { runtimeEnvironmentValue } from './runtimeEnvironment';
import { PublicError } from './safeError';

const config = require('../config/config');
const { parseTags } = require('./triggerTagPolicy');

type CreatableResource = 'tags' | 'correspondents' | 'document_types';

/** False when the settings only allow names Paperless already has. */
function mayCreate(resource: CreatableResource): boolean {
  const existingOnly = {
    tags: config.restrictToExistingTags,
    correspondents: config.restrictToExistingCorrespondents,
    document_types: config.restrictToExistingDocumentTypes
  }[resource];
  return existingOnly !== 'yes';
}

type Exclusion = 'ignored' | 'unknown';

/** Thrown for a document the user excluded with an ignore tag, or when nobody can tell whether they did. */
export class DocumentExcludedError extends PublicError {
  constructor(reason: Exclusion) {
    super(reason === 'ignored'
      ? 'This document has an ignore tag, so Tagvico leaves it alone. Remove the tag in Paperless or change the ignore tags in Settings.'
      : 'Tagvico cannot see every tag of this document, so it cannot rule out an ignore tag and leaves the document alone. Let the Paperless account of Tagvico view all tags.', 409);
    this.name = 'DocumentExcludedError';
  }
}

const comparable = (name: unknown) => String(name).trim().toLowerCase();
const ignoreNames = (): Set<string> => new Set(parseTags(runtimeEnvironmentValue('IGNORE_TAGS', config.ignoreTags)).map(comparable));

const hasIgnoreTags = (): boolean => ignoreNames().size > 0;

const LOOKUP_SIZE = 100;

/**
 * The names of these tags as Paperless has them at this moment. The question is
 * asked by id, not by name: several people can each have a tag called "Private",
 * and a remembered id would miss a tag that was renamed. A tag this account may
 * not see is not in the answer. The saved account asks, because a household
 * member may see fewer tags.
 */
async function tagNames(ids: number[]): Promise<Map<number, string>> {
  const { url, token } = currentConnection();
  const client = createPaperlessClient(url, token, 15_000);
  const names = new Map<number, string>();
  await bindPaperless({ token: undefined }, async () => {
    for (let start = 0; start < ids.length; start += LOOKUP_SIZE) {
      const id__in = ids.slice(start, start + LOOKUP_SIZE).join(',');
      for (let page = 1, more = true; more; page += 1) {
        const { data } = await client.get('/tags/', { params: { id__in, page_size: LOOKUP_SIZE, page } });
        if (!Array.isArray(data?.results)) throw new PublicError('Paperless returned an unexpected answer for /tags/');
        for (const tag of data.results) names.set(Number(tag.id), comparable(tag.name));
        more = Boolean(data.next);
      }
    }
  });
  return names;
}

/** For each document why Tagvico may not work on it, or null. Throws when Paperless cannot be asked. */
async function exclusions(documents: Array<{ tags?: unknown }>): Promise<Array<Exclusion | null>> {
  const ignored = ignoreNames();
  if (!ignored.size) return documents.map(() => null);
  const lists = documents.map(({ tags }) => Array.isArray(tags) ? tags.map(Number) : null);
  const names = await tagNames([...new Set(lists.flatMap((ids) => ids || []))]);
  return lists.map((ids) => {
    if (ids?.some((id) => ignored.has(names.get(id) ?? ''))) return 'ignored';
    // Without all its tags nobody can tell, so the document stays out.
    return !ids || ids.some((id) => !names.has(id)) ? 'unknown' : null;
  });
}

/** The documents Tagvico may work on. */
async function withoutExcluded<T extends { tags?: unknown }>(documents: T[]): Promise<T[]> {
  const reasons = await exclusions(documents);
  const unknown = reasons.filter((reason) => reason === 'unknown').length;
  if (unknown) console.warn(`[WARN] Left ${unknown} documents alone, because the Paperless account of Tagvico cannot see all of their tags. One of them could be an ignore tag.`);
  return documents.filter((_, index) => !reasons[index]);
}

async function assertMayProcess(document: { tags?: unknown }): Promise<void> {
  const [reason] = await exclusions([document]);
  if (reason) throw new DocumentExcludedError(reason);
}

export { assertMayProcess, hasIgnoreTags, mayCreate, withoutExcluded };
