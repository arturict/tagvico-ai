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
import { sameValue } from './paperlessWrite';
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

interface CustomValue { key: string; name: string; suggested: unknown; field: number; value: unknown }

/** The proposal with the ids Paperless has for its names. Creates missing names when the settings allow it. */
async function resolveNames(documentId: number, proposal: Proposal, current: PaperlessDocument): Promise<{ update: JsonRecord; customValues: CustomValue[] }> {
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
  const customValues: CustomValue[] = proposal.custom_fields
    ? await customFieldsService.convertSuggestions(proposal.custom_fields, (name: string) => paperlessService.findExistingCustomField(name))
    : [];
  const correspondent = cleanText(proposal.correspondent);
  // An existing correspondent stays, so a new one is not even created.
  if (correspondent && !current.correspondent) {
    update.correspondent = await lookUp('correspondent', () => paperlessService.getOrCreateCorrespondent(correspondent));
  }
  if (cleanText(proposal.language)) update.language = cleanText(proposal.language);
  if (typeof proposal.owner === 'number' && !current.owner) update.owner = proposal.owner;
  return { update, customValues };
}

interface Applied {
  before: PaperlessDocument;
  after: PaperlessDocument;
  /** Suggestions left out because somebody changed the same field since the analysis. */
  overtaken: Proposal;
}

/**
 * Writes a proposal. The AI request or the approval can take long, and so can
 * creating names, so the values are put together from the document as it is
 * right before the write and keep what changed since. `analysed` is the document
 * the AI saw, when no person looked at the proposal: then a field somebody
 * edited in the meantime stays as it is too.
 */
async function applyProposal(documentId: number, proposal: Proposal, { analysed }: { analysed?: PaperlessDocument } = {}): Promise<Applied> {
  // First, so that no name is created for a document Tagvico may not touch.
  const known: PaperlessDocument = await paperlessService.getDocument(documentId, 'id,tags,correspondent,owner');
  await assertMayProcess(known);
  const { update, customValues } = await resolveNames(documentId, proposal, known);
  const overtaken: Proposal = {};
  const { before, after } = await paperlessService.changeDocument(documentId, (current: PaperlessDocument) => {
    const edited = (field: string, now: unknown, seen: unknown, wanted: unknown) =>
      Boolean(analysed) && !sameValue(field, now, seen) && !sameValue(field, now, wanted);
    const updates = { ...update };
    for (const field of ['title', 'created', 'document_type']) {
      if (updates[field] === undefined || !edited(field, current[field], analysed?.[field], updates[field])) continue;
      delete updates[field];
      overtaken[field] = proposal[field];
    }
    const valueOf = (document: PaperlessDocument | undefined, field: number) =>
      document?.custom_fields?.find((entry) => Number(entry.field) === Number(field))?.value;
    const editedValues = customValues.filter(({ field, value }) => edited('value', valueOf(current, field), valueOf(analysed, field), value));
    if (editedValues.length) {
      overtaken.custom_fields = Object.fromEntries(editedValues.map(({ key, name, suggested }) => [key, { field_name: name, value: suggested }]));
    }
    const values = customValues.filter((entry) => !editedValues.includes(entry));
    if (values.length) updates.custom_fields = customFieldsService.mergeValues(values, current.custom_fields);
    return paperlessService.addSuggested(current, updates);
  });
  return { before, after, overtaken };
}

export { applyProposal, buildProposal, splitByConfidence };
