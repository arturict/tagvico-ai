// services/filingPrompt.ts
//
// What every AI provider is told about the archive before it files a document:
// the names that already exist, the custom fields Paperless knows and the JSON
// answer Tagvico reads. One place, so a setting works the same everywhere.

const config = require('../config/config');
const confidenceGuard = require('./confidenceGuard');
const customFieldsService = require('./customFieldsService');
const promptPolicyService = require('./promptPolicyService');
const RestrictionPromptService = require('./restrictionPromptService');
const tagGroupService = require('./tagGroupService');

export interface ArchiveNames { tags: string[]; correspondents: string[]; documentTypes: string[] }
interface KnownField { name: string }

function usesCustomFields(): boolean {
  return config.limitFunctions?.activateCustomFields !== 'no';
}

/** The fields an operator listed in the settings, by name. */
function configuredFieldNames(): string[] {
  try {
    const parsed = JSON.parse(process.env.CUSTOM_FIELDS || '{}') as { custom_fields?: Array<{ value?: unknown }> };
    return (parsed.custom_fields || []).map((field) => String(field?.value || '').trim()).filter(Boolean);
  } catch {
    console.error('Failed to parse CUSTOM_FIELDS');
    return [];
  }
}

/** The JSON answer the model has to give, including the configured fields. */
export function answerContract(): string {
  const template = Object.fromEntries((usesCustomFields() ? configuredFieldNames() : []).map((name, index) => [
    index, { field_name: name, value: 'Fill in the value based on your analysis' }
  ]));
  const customFields = `"custom_fields": ${JSON.stringify(template, null, 2).split('\n').map((line) => `    ${line}`).join('\n')}`;
  return config.mustHavePrompt.replace('%CUSTOMFIELDS%', () => customFields);
}

/** The custom fields of the connected Paperless, or an empty text. */
export async function knownCustomFields(): Promise<{ names: string[]; prompt: string }> {
  const fields: KnownField[] = usesCustomFields() ? await customFieldsService.listFields() : [];
  if (!fields.length) return { names: usesCustomFields() ? configuredFieldNames() : [], prompt: '' };
  return {
    names: fields.map((field) => field.name),
    prompt: `Known custom fields (from Paperless, with type info):\n${customFieldsService.formatForPrompt(fields)}\n\nUse these field names exactly when populating custom_fields. Drop fields whose declared type does not match the value.`
  };
}

/**
 * The names the model may reuse. Without them a model cannot follow "only
 * existing tags": it invents names, and Tagvico then drops every one of them.
 */
export function existingNames(names: ArchiveNames, listAll = false): string {
  const list = (label: string, values: string[], restricted: unknown) => {
    const only = restricted === 'yes';
    if (!only && !listAll && config.useExistingData !== 'yes') return '';
    const known = values.filter(Boolean).join(', ');
    return only
      ? `Pre-existing ${label} (choose only from this list, leave the field empty when none fits): ${known}`
      : `Pre-existing ${label}: ${known}`;
  };
  return [
    list('tags', names.tags, config.restrictToExistingTags),
    list('correspondents', names.correspondents, config.restrictToExistingCorrespondents),
    list('document types', names.documentTypes, config.restrictToExistingDocumentTypes)
  ].filter(Boolean).join('\n\n');
}

const MAX_EXTERNAL_DATA = 2_000;

/** External API data as text, cut to about 500 tokens. */
export function externalDataText(data: unknown): string | null {
  if (data === null || data === undefined) return null;
  return (typeof data === 'object' ? JSON.stringify(data, null, 2) : String(data)).slice(0, MAX_EXTERNAL_DATA);
}

export interface FilingPromptOptions {
  /** Instructions that came with this one request, for example from a webhook. */
  customPrompt?: string | null;
  /** Text from the configured external API. */
  externalData?: string | null;
  /** List existing names even when "use existing data" is off. */
  listAll?: boolean;
}

export async function filingPrompt(names: ArchiveNames, options: FilingPromptOptions = {}) {
  const fields = await knownCustomFields();
  const instructions = promptPolicyService.configuredPrompt(options.customPrompt);
  const predefinedTags = process.env.USE_PROMPT_TAGS === 'yes';
  let system = predefinedTags
    ? `Take these tags and try to match one or more to the document content.\n\n${instructions}\n\n${config.specialPromptPreDefinedTags}`
    : [existingNames(names, options.listAll), instructions, answerContract()].filter(Boolean).join('\n\n');
  if (!predefinedTags) {
    // Adds the controlled tag list when that policy is on.
    system = RestrictionPromptService.processRestrictionsInPrompt(system, names.tags, names.correspondents);
    if (options.externalData) system += `\n\nAdditional context from external API:\n${options.externalData}`;
  }
  const contract = tagGroupService.promptContract();
  if (contract && !system.includes('CONTROLLED TAGGING:')) system += `\n\n${contract}`;
  system = confidenceGuard.appendConfidencePrompt(system);
  if (fields.prompt) system += `\n\n${fields.prompt}`;
  return { system, fieldNames: fields.names };
}

const score = { type: 'number' };

/** The answer as a strict JSON schema, for providers that can enforce one. */
export function filingSchema(fieldNames: string[]) {
  const confidence = { title: score, correspondent: score, tags: score, document_type: score, custom_fields: score, owner: score };
  const properties = {
    title: { type: 'string' },
    correspondent: { type: 'string' },
    tags: { type: 'array', items: { type: 'string' } },
    document_type: { type: 'string' },
    document_date: { type: 'string' },
    language: { type: 'string' },
    owner: { type: ['string', 'null'] },
    custom_fields: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          field_name: { type: 'string', ...(fieldNames.length ? { enum: [...new Set(fieldNames)] } : {}) },
          value: { type: 'string' }
        },
        required: ['field_name', 'value'],
        additionalProperties: false
      }
    },
    confidence: { type: 'object', properties: confidence, required: Object.keys(confidence), additionalProperties: false }
  };
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false };
}
