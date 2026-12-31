// services/filingRules.ts
//
// The rules every way into Tagvico shares: scans, webhooks, the manual page,
// the bots and the review queue. Whether Tagvico may write by itself is in
// writeMode.ts, and whether an answer is certain enough in confidenceGuard.ts.

import { bindPaperless, currentConnection } from './paperlessConnection';
import { createPaperlessClient } from './paperlessHttp';
import { findByName } from './paperlessWrite';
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

/** Thrown for a document the user excluded with an ignore tag. */
export class DocumentExcludedError extends PublicError {
  constructor() {
    super('This document has an ignore tag, so Tagvico leaves it alone. Remove the tag in Paperless or change the ignore tags in Settings.', 409);
    this.name = 'DocumentExcludedError';
  }
}

/**
 * The ids of the ignore tags as Paperless has them at this moment: a remembered
 * id would miss a tag that was renamed. Throws when Paperless cannot be asked.
 * The saved account looks them up, because a household member may not see each tag.
 */
async function ignoredTagIds(): Promise<Set<number>> {
  const names: string[] = parseTags(runtimeEnvironmentValue('IGNORE_TAGS', config.ignoreTags));
  if (!names.length) return new Set();
  const { url, token } = currentConnection();
  const client = createPaperlessClient(url, token, 15_000);
  const tags = await bindPaperless({ token: undefined }, () => Promise.all(names.map((name) => findByName(client, '/tags/', name))));
  return new Set(tags.flatMap((tag) => tag ? [Number(tag.id)] : []));
}

/** For each document whether Tagvico may work on it. */
async function mayProcess(documents: Array<{ tags?: unknown }>): Promise<boolean[]> {
  const ignored = await ignoredTagIds();
  return documents.map(({ tags }) => {
    if (!ignored.size) return true;
    // Without its tags nobody can tell, so the document stays out.
    return Array.isArray(tags) && !tags.some((tag) => ignored.has(Number(tag)));
  });
}

async function assertMayProcess(document: { tags?: unknown }): Promise<void> {
  if (!(await mayProcess([document]))[0]) throw new DocumentExcludedError();
}

export { assertMayProcess, ignoredTagIds, mayCreate, mayProcess };
