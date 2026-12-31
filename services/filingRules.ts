// services/filingRules.ts
//
// The rules every way into Tagvico shares: scans, webhooks, the manual page,
// the bots and the review queue. Whether Tagvico may write by itself is in
// writeMode.ts, and whether an answer is certain enough in confidenceGuard.ts.

import { PublicError } from './safeError';

const config = require('../config/config');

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

/** False when the document has one of the ignore tags. Throws when Paperless cannot be asked for them. */
async function mayProcess(document: { tags?: unknown }): Promise<boolean> {
  const ignored: Set<number> = await require('./paperlessService').ignoredTagIds();
  return !(Array.isArray(document.tags) ? document.tags : []).some((tag) => ignored.has(Number(tag)));
}

async function assertMayProcess(document: { tags?: unknown }): Promise<void> {
  if (!await mayProcess(document)) throw new DocumentExcludedError();
}

export { assertMayProcess, mayCreate, mayProcess };
