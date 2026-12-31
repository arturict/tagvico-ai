// services/reconciliationService.ts
//
// Removes the local records of documents that were deleted in Paperless. That
// cannot be undone, so a document missing from the list is only a hint:
// Paperless has to confirm each one, and it must be the Paperless the records
// were made with.

import { bindPaperless, madeHere } from './paperlessConnection';
import { PublicError } from './safeError';

const paperlessService = require('./paperlessService');
const documentModel = require('../models/document');

async function goneDocuments(): Promise<number[]> {
  const [listed, tracked]: number[][] = await Promise.all([
    paperlessService.getAllDocumentIdsUnfiltered(),
    documentModel.getTrackedDocumentIds()
  ]);
  if (tracked.length && !listed.length) {
    throw new PublicError('Paperless shows no documents at all. That is more likely a missing permission than an empty archive, so nothing was removed.', 502);
  }
  const existing = new Set(listed);
  const gone: number[] = [];
  for (const documentId of tracked) {
    if (existing.has(documentId)) continue;
    const records: string[] = await documentModel.getLocalRecordTimes(documentId);
    if (records.every(madeHere) && await paperlessService.isDocumentGone(documentId)) gone.push(documentId);
  }
  return gone;
}

const preview = () => bindPaperless({}, goneDocuments);

const run = () => bindPaperless({}, async () => {
  const documentIds = await goneDocuments();
  for (const documentId of documentIds) await documentModel.purgeLocalDocument(documentId);
  return { removed: documentIds.length, documentIds };
});

export = { preview, run };
