// services/reviewService.js
//
// Durable, SQLite-backed review-first queue. Operators can instead choose
// automatic mode, which keeps Tagvico's original direct-write workflow.

import { loadReviewConfig, getWriteMode, isReviewModeEnabled, normalizeWriteMode, REVIEW_PATH, WRITE_MODES, writeReviewConfig } from './writeMode';
import { applyProposal } from './documentUpdateService';
import { assertMadeHere } from './paperlessConnection';
import { errorText as errorMessage, PublicError } from './safeError';
 
const documentModel = require('../models/document');
 
const paperlessService = require('./paperlessService');
 
const historyService = require('./historyService');
const { compareMetadata } = require('./metadataDiff');

type JsonRecord = Record<string, unknown>;
interface Metadata extends JsonRecord {
  title?: string | null;
  correspondent?: string | number | null;
  tags?: number[];
  document_type?: number | null;
  custom_fields?: unknown;
  owner?: number | null;
  created?: string | null;
  language?: string | null;
}
interface AnalysisMetrics {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}
interface DocumentRecord extends JsonRecord {
  id?: number;
  document_id?: number;
  title?: string | null;
  created?: string | null;
  owner?: number | null;
  tags?: number[];
  correspondent?: number | null;
}
interface SuggestionRow extends JsonRecord {
  id?: number;
  document_id: number;
  title?: string | null;
  proposed_metadata?: string | JsonRecord;
  original_metadata?: string | JsonRecord;
  diff?: string | unknown[];
  analysis_metrics?: string | AnalysisMetrics | null;
}
interface ParsedSuggestion extends JsonRecord {
  document_id: number;
  title?: string | null;
  proposed_metadata: JsonRecord;
  original_metadata: JsonRecord;
  diff: unknown[];
  analysis_metrics: AnalysisMetrics | null;
}
interface StageSuggestionOptions {
  /** The document as the analysis saw it. */
  doc?: DocumentRecord;
  proposal?: JsonRecord;
  metrics?: AnalysisMetrics | null;
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined || value === '') return fallback;
  try {
    return JSON.parse(String(value)) as T;
  } catch {
    return fallback;
  }
}

function parseSuggestion(row: SuggestionRow | null | undefined): ParsedSuggestion | null {
  if (!row) return null;
  return {
    ...row,
    proposed_metadata: parseJson(row.proposed_metadata, {}),
    original_metadata: parseJson(row.original_metadata, {}),
    diff: parseJson(row.diff, []),
    analysis_metrics: parseJson(row.analysis_metrics, null)
  };
}

function cleanText(value: unknown): string | null {
  const text = String(value || '').trim();
  return text || null;
}

function previewMetadata(snapshot: JsonRecord = {}, proposal: JsonRecord = {}): JsonRecord {
  const before: JsonRecord = {};
  for (const key of Object.keys(proposal || {})) before[key] = snapshot[key];
  return before;
}

/**
 * Atomically reserve a slot before an AI request. A null return means a
 * previous automatic scan has already staged (or is staging) this document.
 */
async function reserveSuggestion(document: DocumentRecord | number, source = 'automatic') {
  const record = typeof document === 'object' ? document : null;
  const documentId = Number(record?.id || record?.document_id || document);
  if (!Number.isFinite(documentId) || documentId <= 0) return null;
  return documentModel.reserveReviewSuggestion(documentId, record?.title || null, source);
}

async function stageSuggestion(reservationId: number, { doc = {}, proposal = {}, metrics = null }: StageSuggestionOptions) {
  const { unclear: _unclear, ...changes } = proposal;
  const diff = compareMetadata(previewMetadata(doc, changes), changes);
  const staged = await documentModel.stageReviewSuggestion(reservationId, {
    title: cleanText(proposal.title) || doc.title || null,
    proposedMetadata: proposal,
    originalMetadata: doc,
    diff,
    metrics
  });
  if (!staged) return null;

  // Cost accounting is local-only and remains useful even though no Paperless
  // document was changed in dry-run mode.
  if (metrics) {
    await documentModel.addOpenAIMetrics(
      staged.document_id,
      metrics.promptTokens || 0,
      metrics.completionTokens || 0,
      metrics.totalTokens || 0
    );
  }
  return parseSuggestion(staged);
}

async function failSuggestion(reservationId: number, error: unknown) {
  if (!reservationId) return false;
  return documentModel.failReviewSuggestion(reservationId, error);
}

async function listPendingSuggestions(limit = 50) {
  const rows = await documentModel.listPendingReviewSuggestions(limit);
  return rows.map(parseSuggestion);
}

async function correspondentDisplayName(before: DocumentRecord, after: DocumentRecord, proposal: JsonRecord) {
  if (!after.correspondent) return null;
  const proposedName = cleanText(proposal.correspondent);
  if (after.correspondent !== before.correspondent && proposedName) return proposedName;
  return cleanText((await paperlessService.getCorrespondentNameById(after.correspondent))?.name);
}

/**
 * What the reviewer approved. Suggestions from before 3.2 also carry the title
 * and date the document had; those are no changes and must not overwrite newer ones.
 */
function approvedChanges({ proposed_metadata: proposal, original_metadata: original }: ParsedSuggestion): JsonRecord {
  const { unclear: _unclear, ...changes } = proposal;
  for (const field of ['title', 'created']) {
    if (cleanText(changes[field]) === cleanText(original[field])) delete changes[field];
  }
  if (changes.created) changes.created = paperlessService.normalizeDocumentDate(changes.created);
  return changes;
}

/**
 * Apply an individual stored suggestion. This intentionally ignores DRY_RUN:
 * dry-run blocks automation, never an authenticated human's explicit action.
 */
async function applySuggestion(id: number, reviewedBy: string | null = null) {
  const suggestion = await documentModel.claimReviewSuggestionForApply(id, reviewedBy);
  if (!suggestion) return { ok: false, reason: 'Suggestion is no longer pending', status: 409 };

  const parsed = parseSuggestion(suggestion);
  let paperlessApplied = false;
  try {
    // Preserve the exact Paperless snapshot captured before inference. This is
    // local-only and makes rollback/history useful even if the process exits
    // immediately after Paperless accepts the patch.
    if (!parsed) throw new PublicError('Stored review suggestion is invalid');
    assertMadeHere(parsed.created_at, 'This suggestion', 'Reject it and scan the document again.');
    await documentModel.saveOriginalSnapshot(parsed.document_id, parsed.original_metadata || {});
    const { before, after } = await applyProposal(parsed.document_id, approvedChanges(parsed));
    paperlessApplied = true;

    const diff = compareMetadata(before, after);
    historyService.addToHistory(
      parsed.document_id,
      after.tags || [],
      after.title || parsed.title || null,
      await correspondentDisplayName(before, after, parsed.proposed_metadata),
      diff,
      {
        eventType: 'processed',
        source: parsed.source || 'review',
        metadata: after,
        metrics: parsed.analysis_metrics || {}
      }
    );
    const completed = await documentModel.completeReviewSuggestion(id, {
      diff,
      reviewedBy
    });
    if (!completed) {
      // The Paperless mutation already succeeded, so this must never release
      // the row to pending and risk a duplicate apply.
      return {
        ok: false,
        reason: 'Paperless was updated, but the local review state could not be finalized',
        status: 500
      };
    }
    return {
      ok: true,
      suggestion: { ...parsed, status: 'applied', diff },
      diff
    };
  } catch (error: unknown) {
    if (!paperlessApplied) {
      await documentModel.releaseReviewSuggestionAfterApplyFailure(id, errorMessage(error));
    }
    return {
      ok: false,
      reason: paperlessApplied
        ? `Paperless was updated, but local finalization failed: ${errorMessage(error)}`
        : errorMessage(error),
      status: paperlessApplied ? 500 : (error as { status?: number })?.status === 409 ? 409 : 502
    };
  }
}

async function rejectSuggestion(id: number, reviewedBy: string | null = null, note: string | null = null) {
  const rejected = await documentModel.rejectReviewSuggestion(id, reviewedBy, note);
  if (!rejected) return { ok: false, reason: 'Suggestion is no longer pending', status: 409 };
  return { ok: true, suggestion: parseSuggestion(rejected) };
}

// Kept for compatibility with callers that explicitly submit a manual patch.
// It is an explicit user action, so DRY_RUN does not block it.
async function applyMetadata(documentId: number, metadata: Metadata = {}) {
  if (!documentId) return { ok: false, reason: 'documentId is required', dryRun: isReviewModeEnabled() };
  if (typeof paperlessService.patchDocument !== 'function') {
    return { ok: false, reason: 'paperlessService.patchDocument not implemented', dryRun: isReviewModeEnabled() };
  }
  const result = await paperlessService.patchDocument(documentId, metadata);
  if (!result.ok) return { ok: false, reason: result.error || 'patch failed', dryRun: isReviewModeEnabled() };
  historyService.addToHistory(
    documentId,
    metadata.tags || result.after?.tags || [],
    metadata.title || result.after?.title || null,
    metadata.correspondent || result.after?.correspondent || null,
    result.diff || [],
    {
      eventType: 'processed',
      source: 'manual',
      metadata: result.after || metadata
    }
  );
  return { ok: true, dryRun: isReviewModeEnabled(), diff: result.diff || [] };
}

module.exports = {
  REVIEW_PATH,
  WRITE_MODES,
  normalizeWriteMode,
  loadReviewConfig,
  writeReviewConfig,
  getWriteMode,
  isReviewModeEnabled,
  isDryRunEnabled: isReviewModeEnabled,
  parseSuggestion,
  reserveSuggestion,
  hasActiveSuggestion: documentModel.hasActiveReviewSuggestion,
  stageSuggestion,
  failSuggestion,
  listPendingSuggestions,
  // Older route code called this method; it now deliberately reads the real
  // queue rather than projecting unrelated history rows.
  listRecentAnalyses: listPendingSuggestions,
  applySuggestion,
  rejectSuggestion,
  applyMetadata
};
