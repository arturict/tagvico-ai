// services/documentUpdateService.ts
//
// Turns one AI analysis into the update of a Paperless document, in two steps:
//
//   buildProposal()  what the analysis suggests, by name. Reads only.
//   applyProposal()  writes it. This is the first moment anything is created
//                    or changed in Paperless.
//
// Scans, webhooks and bot uploads write the proposal at once in automatic mode;
// in "Review first" it waits in the queue and the same applyProposal() runs
// after the approval. So the rules cannot differ between the ways a document
// reaches Tagvico.

import { assertMayProcess } from './filingRules';
import { errorText as errorMessage } from './safeError';

const config = require('../config/config');
const paperlessService = require('./paperlessService');
const controlledTaggingService = require('./controlledTaggingService');
const customFieldsService = require('./customFieldsService');
const ownerProfileService = require('./ownerProfileService');
const tagGroupService = require('./tagGroupService');

type JsonRecord = Record<string, unknown>;
interface PaperlessDocument extends JsonRecord {
  id?: number;
  title?: string | null;
  created?: string | null;
  owner?: number | null;
  tags?: number[];
  correspondent?: number | null;
  custom_fields?: Array<{ field: number; value: unknown }>;
}
interface Analysis { document?: JsonRecord }
/** Suggested values by Paperless field. `unclear` lists what could not be read for certain. */
type Proposal = JsonRecord & { unclear?: string[] };

function cleanText(value: unknown): string | null {
  return String(value ?? '').trim() || null;
}

const writes = (setting: string) => config.limitFunctions?.[setting] !== 'no';
const isHeld = (analysis: Analysis, field: string) =>
  Array.isArray(analysis.document?.held_for_review) && (analysis.document.held_for_review as unknown[]).includes(field);

async function suggestedOwner(analysis: Analysis, doc: PaperlessDocument, content: string): Promise<number | null> {
  if (config.activateOwnerAssignment === 'no' || doc.owner) return null;
  try {
    const users = await paperlessService.getUsers();
    const match = ownerProfileService.findOwnerMatch({ content, analysis, doc, users, rawProfiles: config.ownerProfiles });
    return match?.id || null;
  } catch (error) {
    // An owner is optional and must not discard an otherwise useful result.
    console.warn('[WARN] Could not prepare an owner suggestion:', errorMessage(error));
    return null;
  }
}

/**
 * What the analysis would change, under the current settings. Names stay names:
 * looking them up can create them, so that waits for applyProposal(). A value
 * the document already has is left out, and a date or amount that can be read
 * in two ways goes to `unclear` for a person instead of being guessed.
 */
async function buildProposal(analysis: Analysis, doc: PaperlessDocument, content = ''): Promise<Proposal> {
  const suggested = analysis.document || {};
  const proposal: Proposal = {};
  const unclear: string[] = [];

  if (writes('activateTagging')) {
    proposal.tags = tagGroupService.enforceSuggestions(suggested.tags).valid;
  } else if (config.addAIProcessedTag === 'yes') {
    proposal.tags = tagGroupService.cleanTags(String(config.addAIProcessedTags).split(','));
  }

  const title = cleanText(suggested.title);
  if (writes('activateTitle') && title && title !== cleanText(doc.title)) proposal.title = title;

  const dateText = cleanText(suggested.document_date);
  if (dateText) {
    const created = paperlessService.normalizeDocumentDate(dateText);
    if (!created) unclear.push(`Date: ${dateText}`);
    else if (created !== String(doc.created || '').slice(0, 10)) proposal.created = created;
  }

  const documentType = cleanText(suggested.document_type);
  if (writes('activateDocumentType') && documentType) proposal.document_type = documentType;

  if (writes('activateCustomFields') && suggested.custom_fields) {
    const { usable, unusable } = await customFieldsService.checkSuggestions(suggested.custom_fields);
    if (Object.keys(usable).length) proposal.custom_fields = usable;
    unclear.push(...unusable);
  }

  const correspondent = cleanText(suggested.correspondent);
  if (writes('activateCorrespondents') && correspondent && !doc.correspondent) proposal.correspondent = correspondent;

  const language = cleanText(suggested.language);
  if (language) proposal.language = language;

  const owner = await suggestedOwner(analysis, doc, content);
  if (owner) proposal.owner = owner;

  if (unclear.length) proposal.unclear = unclear;
  return proposal;
}

/**
 * Parts a proposal into what may be written without asking and what a person
 * has to look at, because the model was not sure or the value is unclear.
 */
function splitByConfidence(proposal: Proposal, analysis: Analysis): { certain: Proposal; held: Proposal } {
  const certain: Proposal = {};
  const held: Proposal = {};
  for (const [field, value] of Object.entries(proposal)) {
    // The tag that marks processed documents is a setting, not a suggestion.
    const isSuggestion = field !== 'tags' || writes('activateTagging');
    if (field === 'unclear' || (isSuggestion && isHeld(analysis, field === 'created' ? 'document_date' : field))) held[field] = value;
    else certain[field] = value;
  }
  // An owner is never set without a person unless the operator allowed it, and
  // asking about it for every document would flood the queue.
  delete held.owner;
  if (Array.isArray(held.tags) && !held.tags.length) delete held.tags;
  delete held.language;
  return { certain, held };
}

/** A name Paperless refuses is left out; any other failure ends the write, so nothing gets lost unnoticed. */
async function lookUp(kind: string, find: () => Promise<{ id: number } | null>): Promise<number | undefined> {
  try {
    return (await find())?.id;
  } catch (error) {
    if ((error as { response?: { status?: number } })?.response?.status !== 400) throw error;
    console.warn(`[WARN] Paperless does not accept the suggested ${kind}.`);
    return undefined;
  }
}

/** The Paperless update for a proposal. Creates missing names when the settings allow it. */
async function resolveProposal(documentId: number, proposal: Proposal, current: PaperlessDocument): Promise<JsonRecord> {
  const update: JsonRecord = {};
  if (Object.hasOwn(proposal, 'tags')) {
    const { tagIds, errors } = await controlledTaggingService.processSuggestions(documentId, proposal.tags);
    if (errors?.length) console.warn(`[WARN] ${errors.length} tag(s) of document ${documentId} could not be used.`);
    update.tags = tagIds || [];
  }
  if (cleanText(proposal.title)) update.title = cleanText(proposal.title);
  if (cleanText(proposal.created)) update.created = cleanText(proposal.created);
  const documentType = cleanText(proposal.document_type);
  if (documentType) update.document_type = await lookUp('document type', () => paperlessService.getOrCreateDocumentType(documentType));
  if (proposal.custom_fields) {
    const customFields = await customFieldsService.mergeSuggestions(
      await customFieldsService.listFields(),
      proposal.custom_fields,
      // Paperless replaces the whole list, so the values it has now go along.
      current.custom_fields || await paperlessService.getExistingCustomFields(documentId),
      (name: string) => paperlessService.findExistingCustomField(name)
    );
    if (customFields.length) update.custom_fields = customFields;
  }
  const correspondent = cleanText(proposal.correspondent);
  // An existing correspondent stays, so a new one is not even created.
  if (correspondent && !current.correspondent) {
    update.correspondent = await lookUp('correspondent', () => paperlessService.getOrCreateCorrespondent(correspondent));
  }
  if (cleanText(proposal.language)) update.language = cleanText(proposal.language);
  if (typeof proposal.owner === 'number' && !current.owner) update.owner = proposal.owner;
  return update;
}

/**
 * Writes a proposal. The AI request or the approval can take long, so this
 * always starts from the document as it is now and keeps what changed since.
 */
async function applyProposal(documentId: number, proposal: Proposal): Promise<{ before: PaperlessDocument; after: PaperlessDocument }> {
  const before: PaperlessDocument = await paperlessService.getDocument(documentId);
  await assertMayProcess(before);
  const update = await resolveProposal(documentId, proposal, before);
  const after = await paperlessService.updateDocument(documentId, update, { current: before, throwOnError: true });
  return { before, after };
}

export { applyProposal, buildProposal, resolveProposal, splitByConfidence };
