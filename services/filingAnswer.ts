// services/filingAnswer.ts
//
// Reads a model's answer about one document, for every AI provider. The form is
// checked before anything is filled in: {"error":"no data"} must not become a
// document without tags that counts as done.

import { parseModelAnswer, ProviderError, UNREADABLE_ANSWER } from './providerFailure';

const confidenceGuard = require('./confidenceGuard');

type Answer = Record<string, unknown>;

const TEXT_FIELDS = ['title', 'correspondent', 'document_type', 'document_date', 'language', 'owner'] as const;
const isText = (value: unknown) => typeof value === 'string' || typeof value === 'number';
const isEmpty = (value: unknown) => value === null || value === undefined;

/** The fields Tagvico reads, with what waits for a person. Throws when the answer does not have the requested form. */
export function filingAnswer(answer: Answer): Answer {
  const { tags, custom_fields: customFields, confidence } = answer;
  const usable = Array.isArray(tags) && tags.every(isText)
    // A sender may be unknown, but the answer has to say so.
    && 'correspondent' in answer
    && TEXT_FIELDS.every((field) => isEmpty(answer[field]) || isText(answer[field]))
    && (isEmpty(customFields) || typeof customFields === 'object');
  if (!usable) throw new ProviderError(UNREADABLE_ANSWER, 'document');
  return confidenceGuard.annotateHeldFields({
    ...Object.fromEntries(TEXT_FIELDS.map((field) => [field, answer[field] || null])),
    tags: tags.map(String),
    custom_fields: customFields || null,
    confidence: confidence ?? null
  });
}

/** The same for an answer that is still text. */
export const readFilingAnswer = (text: unknown): Answer => filingAnswer(parseModelAnswer(text));
