// services/manualDocumentUpdate.ts
//
// Saves the fields a person reviewed on the manual page. Other than an AI
// result, their choice replaces what the document has.

import paperlessService from './paperlessService';

const documentModel = require('../models/document');

export interface ManualUpdate {
  documentId?: unknown;
  title?: unknown;
  tags?: unknown;
  correspondent?: unknown;
  documentType?: unknown;
  ownerId?: unknown;
}

export class ManualUpdateError extends Error {
  constructor(readonly status: number, message: string, readonly errors?: unknown[]) { super(message); }
}

const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';

/** Tags come as names or ids. A tag may be called "2024", so a known name wins. */
async function tagNames(tags: unknown[]): Promise<string[]> {
  const existing = new Set((await paperlessService.getTags({ throwOnError: true })).map((tag) => String(tag.name).toLowerCase()));
  const names: string[] = [];
  for (const tag of tags) {
    const value = String(tag ?? '').trim();
    if (!value) continue;
    const isId = /^\d+$/.test(value) && (typeof tag === 'number' || !existing.has(value.toLowerCase()));
    const name = isId ? await paperlessService.getTagTextFromId(Number(value)) : value;
    // Leaving the tag out would take it off the document without a word.
    if (!name) throw new ManualUpdateError(400, `Paperless has no tag with the ID ${value}.`);
    names.push(name);
  }
  return names;
}

/** A field that is left out stays as it is; an empty name clears it. */
export async function saveManualUpdate(input: ManualUpdate) {
  const documentId = Number(input.documentId);
  if (!Number.isSafeInteger(documentId) || documentId <= 0) throw new ManualUpdateError(400, 'A valid document ID is required.');

  const updates: Record<string, unknown> = {};
  if (Array.isArray(input.tags)) {
    const { tagIds, errors } = await paperlessService.processTags(await tagNames(input.tags));
    if (errors.length) throw new ManualUpdateError(400, 'Some tags could not be used.', errors);
    updates.tags = tagIds;
  }
  if (text(input.title)) updates.title = text(input.title);
  if (typeof input.correspondent === 'string') {
    const correspondent = text(input.correspondent) ? await paperlessService.getOrCreateCorrespondent(text(input.correspondent)) : null;
    if (text(input.correspondent) && !correspondent) throw new ManualUpdateError(400, 'This correspondent does not exist, and Tagvico is set to use existing ones only.');
    updates.correspondent = correspondent ? correspondent.id : null;
  }
  if (typeof input.documentType === 'string') {
    const documentType = text(input.documentType) ? await paperlessService.getOrCreateDocumentType(text(input.documentType)) : null;
    if (text(input.documentType) && !documentType) throw new ManualUpdateError(400, 'This document type does not exist, and Tagvico is set to use existing ones only.');
    updates.document_type = documentType ? documentType.id : null;
  }
  // Without an owner Paperless shows a document to every user, so an empty
  // value never removes one.
  if (Number(input.ownerId) > 0) updates.owner = Number(input.ownerId);
  if (!Object.keys(updates).length) throw new ManualUpdateError(400, 'No changes provided');

  // A person chose this document and these values, so an ignore tag does not matter here.
  const { after: document } = await paperlessService.changeDocument(documentId, () => paperlessService.writable(updates), { evenIfExcluded: true });
  await documentModel.addProcessedDocument(documentId, document.title);
  return document;
}
