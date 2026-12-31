// services/documentPipeline.ts
//
// The one way a document goes from Paperless through the AI provider to a
// review suggestion or a Paperless update. Scheduled scans, "Scan now" and the
// webhook all use it, so they follow the same rules and never work on the same
// document at the same time.

import { applyProposal, buildProposal, splitByConfidence } from './documentUpdateService';
import { DocumentExcludedError } from './filingRules';
import { forModel } from './modelGate';
import { modelNotice } from './modelLifecycle';
import { archiveOf, assertStillConnected, bindPaperless, boundIdentity, ConnectionChangedError } from './paperlessConnection';
import { paperlessStatus } from './paperlessHttp';
import { WriteConflictError } from './paperlessWrite';
import { classifyProviderFailure, ProviderError, requestedWaitMs } from './providerFailure';
import type { ProviderFailure } from './providerFailure';
import { applySavedSettings } from './settingsRuntimeSync';
import { errorText as errorMessage, PublicError } from './safeError';
import { isReviewModeEnabled } from './writeMode';

const config = require('../config/config');
const AIServiceFactory = require('./aiServiceFactory');
const documentModel = require('../models/document');
const historyService = require('./historyService');
const paperlessService = require('./paperlessService');
const reviewService = require('./reviewService');
const tagGroupService = require('./tagGroupService');
const controlledTaggingService = require('./controlledTaggingService');
const { compareMetadata } = require('./metadataDiff');

export type ScanSource = 'scheduler' | 'startup' | 'manual' | 'webhook' | 'upload';
interface NamedResource { name: string }
interface PaperlessDocument {
  id: number;
  title: string;
  content?: string;
  created?: string;
  owner?: number | null;
  tags?: number[];
  user_can_change?: boolean;
  [key: string]: unknown;
}
type DocumentReference = Pick<PaperlessDocument, 'id' | 'title'>;
interface Analysis {
  error?: string;
  failure?: ProviderFailure;
  retryAfterMs?: number | null;
  document: { correspondent?: string; [key: string]: unknown };
  metrics?: { promptTokens?: number; completionTokens?: number; totalTokens?: number } | null;
}
/** The names the AI may choose from, read once per scan. */
interface Vocabulary { tags: string[]; correspondents: string[]; documentTypes: string[] }
interface Outcome {
  status: 'processed' | 'staged' | 'skipped' | 'failed';
  error?: string;
  /** Set when the provider, not the document, was the problem. */
  provider?: 'rejected' | 'unavailable';
  title?: string;
  /** Why a document was left alone. */
  reason?: string;
  /** Fields that wait for a person because the AI was not sure or somebody edited them. */
  held?: string[];
}
/** What one document needs over several attempts. */
interface Work {
  document: DocumentReference;
  vocabulary: Vocabulary;
  source: ScanSource;
  customPrompt: string | null;
  /** Kept when only the write failed, so that it is not paid for twice. */
  result?: { analysis: Analysis; original: PaperlessDocument; content: string };
}
export interface ScanResult {
  visible: number;
  eligible: number;
  processed: number;
  stagedForReview: number;
  skipped: number;
  failed: number;
  stopped: boolean;
  /** Why the scan ended before all documents were handled. */
  error?: string;
}
interface ScanControl {
  running: boolean;
  stopRequested: boolean;
  startedAt: string | null;
  source: ScanSource | null;
  last: (ScanResult & { source: ScanSource; finishedAt: string }) | null;
}

const MAX_CONTENT_LENGTH = 50_000;
/** After this many documents in a row the provider is considered down. */
const PROVIDER_FAILURE_LIMIT = 3;
/** Wait before a failed AI request is sent again; tests set it to 0. */
export const retryDelay = { baseMs: 2_000 };

const MAX_RETRY_WAIT_MS = 60_000;

/** Adds why the saved model stopped working when its provider retired it. */
function withModelNotice(message: string): string {
  const notice = modelNotice(config.aiProvider, config.aiModel);
  return notice?.retired ? `${notice.message} (${message})` : message;
}
const sleep = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

export const scanControl: ScanControl = { running: false, stopRequested: false, startedAt: null, source: null, last: null };

function waitBeforeRetry(attempt: number, error: unknown): number {
  const wait = retryDelay.baseMs * 3 ** (attempt - 1);
  return retryDelay.baseMs ? Math.min(Math.max(wait, requestedWaitMs(error) || 0), MAX_RETRY_WAIT_MS) : 0;
}

const HISTORY_SOURCES: Record<ScanSource, string> = {
  scheduler: 'automatic', startup: 'automatic', manual: 'manual-scan', webhook: 'webhook', upload: 'bot-upload'
};

// One document at a time per id: a webhook may arrive for a document the
// running scan is working on.
const documentLocks = new Map<number, Promise<unknown>>();
async function withDocument<T>(documentId: number, action: () => Promise<T>): Promise<T> {
  const previous = documentLocks.get(documentId) || Promise.resolve();
  const current = previous.catch(() => undefined).then(action);
  documentLocks.set(documentId, current);
  try {
    return await current;
  } finally {
    if (documentLocks.get(documentId) === current) documentLocks.delete(documentId);
  }
}

async function loadVocabulary(): Promise<Vocabulary> {
  const [tags, correspondents, documentTypes]: NamedResource[][] = await Promise.all([
    paperlessService.getTags({ throwOnError: true }),
    paperlessService.listCorrespondentsNames({ throwOnError: true }),
    paperlessService.listDocumentTypesNames({ throwOnError: true })
  ]);
  const names = (entries: NamedResource[]) => entries.map((entry) => entry.name);
  return { tags: names(tags), correspondents: names(correspondents), documentTypes: names(documentTypes) };
}

/** Local decisions that keep a document away from the AI provider. */
async function isAlreadyHandled(documentId: number): Promise<boolean> {
  return await documentModel.isDocumentProcessed(documentId)
    || await documentModel.isDocumentFailed(documentId)
    || await documentModel.isDocumentIgnored(documentId)
    // A queued review stays authoritative even if automatic writes are enabled
    // later: no second paid request, and no write around the human decision.
    || await reviewService.hasActiveSuggestion(documentId);
}

async function analysisOptions() {
  const options: Record<string, unknown> = {
    restrictToExistingTags: config.restrictToExistingTags === 'yes',
    restrictToExistingCorrespondents: config.restrictToExistingCorrespondents === 'yes'
  };
  if (config.externalApiConfig?.enabled === 'yes') {
    try {
      const data = await require('./externalApiService').fetchData();
      if (data !== null && data !== undefined) options.externalApiData = data;
    } catch (error) {
      console.error('[ERROR] Failed to fetch external API data:', errorMessage(error));
    }
  }
  return options;
}

/** Puts a result, or the uncertain part of it, in the review queue. False when one is waiting there already. */
async function stage(work: Work, proposal: Record<string, unknown>, metrics: Analysis['metrics'] = null, reservation: { id: number } | null = null): Promise<boolean> {
  const { document, source, result } = work;
  assertStillConnected();
  const slot = reservation || await reviewService.reserveSuggestion(document, HISTORY_SOURCES[source]);
  if (!slot) return false;
  const suggestion = await reviewService.stageSuggestion(slot.id, { doc: result?.original, proposal, metrics });
  if (!suggestion) throw new PublicError('Review reservation could not be staged');
  return true;
}

/**
 * Writes what the AI was sure about and leaves the rest for a person. When
 * nothing was written and something waits, the document counts as waiting.
 */
async function saveToPaperless(work: Work, proposal: Record<string, unknown>): Promise<Outcome> {
  const { analysis, original } = work.result as NonNullable<Work['result']>;
  const documentId = work.document.id;
  const { certain, held } = splitByConfidence(proposal, analysis);
  const metrics = {
    promptTokens: analysis.metrics?.promptTokens || 0,
    completionTokens: analysis.metrics?.completionTokens || 0,
    totalTokens: analysis.metrics?.totalTokens || 0
  };
  const waitForPerson = async (waiting: Record<string, unknown>): Promise<Outcome> =>
    ({ status: await stage(work, waiting, metrics) ? 'staged' : 'skipped', held: Object.keys(waiting) });
  if (Object.keys(held).length && !Object.keys(certain).length) return waitForPerson(held);

  assertStillConnected();
  await documentModel.saveOriginalSnapshot(documentId, original);
  let applied;
  try {
    applied = await applyProposal(documentId, certain, { analysed: original });
  } catch (error) {
    // Paperless has something else now than Tagvico expected, so a person decides.
    if (error instanceof WriteConflictError) {
      console.warn(`[WARN] Document ${documentId}: ${error.message}`);
      return waitForPerson(proposal);
    }
    throw error;
  }
  const { before, after, overtaken } = applied;
  Object.assign(held, overtaken);
  if (certain.tags) controlledTaggingService.reportUnknown(documentId, analysis.document.tags);
  if (after === before && Object.keys(held).length) return waitForPerson(held);

  const historySaved = historyService.addToHistory(
    documentId,
    after.tags || [],
    after.title || null,
    analysis.document.correspondent || null,
    compareMetadata(before, after),
    { eventType: 'processed', source: HISTORY_SOURCES[work.source], metadata: after, metrics }
  );
  if (!historySaved) throw new PublicError(`Could not persist history for document ${documentId}`);
  const metricsSaved = await documentModel.addOpenAIMetrics(documentId, metrics.promptTokens, metrics.completionTokens, metrics.totalTokens);
  if (!metricsSaved) throw new PublicError(`Could not persist token metrics for document ${documentId}`);
  await documentModel.addProcessedDocument(documentId, after.title);
  if (Object.keys(held).length) await stage(work, held);
  return { status: 'processed', title: String(after.title || ''), held: Object.keys(held) };
}

async function analyze(original: PaperlessDocument, content: string, { vocabulary, customPrompt }: Work): Promise<Analysis> {
  const policy = tagGroupService.getConfig();
  const analysis: Analysis = await AIServiceFactory.getService().analyzeDocument(
    content,
    policy.enabled ? policy.vocabulary : vocabulary.tags,
    vocabulary.correspondents,
    vocabulary.documentTypes,
    original.id,
    customPrompt,
    await analysisOptions()
  );
  if (analysis.error) throw new ProviderError(`Document analysis failed: ${analysis.error}`, analysis.failure || 'document', analysis.retryAfterMs);
  return analysis;
}

/** Reads the document and asks the AI about it. Returns an outcome when it is left alone. */
async function readAndAnalyze(work: Work, reservation: { id: number } | null): Promise<Outcome | null> {
  const { document } = work;
  const original: PaperlessDocument = await paperlessService.getDocument(document.id);
  if (!original.user_can_change) {
    console.log(`[DEBUG] Document ${document.id} is not editable by the Tagvico user, skipping`);
    if (reservation) await reviewService.failSuggestion(reservation.id, 'document is not editable');
    await documentModel.setProcessingStatus(document.id, document.title, 'complete');
    return { status: 'skipped', reason: 'I may not edit it' };
  }

  const content = String(original.content || '').slice(0, MAX_CONTENT_LENGTH);
  if (!content || content.length < config.minContentLength) {
    console.log(`[DEBUG] Document ${document.id} has insufficient OCR content`);
    if (config.ocr?.enabled === 'yes') await documentModel.addToOcrQueue(document.id, document.title, 'short_content');
    else await documentModel.addFailedDocument(document.id, document.title, 'short_content_ocr_disabled', 'ocr');
    await documentModel.setProcessingStatus(document.id, document.title, 'failed');
    if (reservation) await reviewService.failSuggestion(reservation.id, 'insufficient OCR content');
    return { status: await documentModel.isDocumentFailed(document.id) ? 'failed' : 'skipped' };
  }
  work.result = { analysis: await analyze(original, content, work), original, content };
  return null;
}

/** One attempt. Throws when the AI provider or Paperless fails. */
async function processOnce(work: Work): Promise<Outcome> {
  const { document, source } = work;
  if (await isAlreadyHandled(document.id)) return { status: 'skipped' };

  // Reserve before the paid request. The database allows one active review per
  // document, so a second worker stops here.
  const reviewMode = isReviewModeEnabled();
  const reservation = reviewMode
    ? await reviewService.reserveSuggestion(document, HISTORY_SOURCES[source])
    : null;
  if (reviewMode && !reservation) return { status: 'skipped' };

  await documentModel.setProcessingStatus(document.id, document.title, 'processing');
  try {
    const leftAlone = work.result ? null : await forModel(() => readAndAnalyze(work, reservation));
    if (leftAlone) return leftAlone;

    const { analysis, original, content } = work.result as NonNullable<Work['result']>;
    const proposal = await buildProposal(analysis, original, content);
    let outcome: Outcome | null = null;
    if (!reservation) {
      try {
        outcome = await saveToPaperless(work, proposal);
      } catch (error) {
        // Somebody switched to "Review first" while the AI was working.
        if ((error as Error)?.name !== 'WriteModeChangedError') throw error;
      }
    }
    outcome ||= { status: await stage(work, proposal, analysis.metrics, reservation) ? 'staged' : 'skipped' };
    await documentModel.setProcessingStatus(document.id, document.title, 'complete');
    return outcome;
  } catch (error) {
    if (reservation) await reviewService.failSuggestion(reservation.id, errorMessage(error));
    throw error;
  }
}

/** Reasons to leave a document alone that are no failure: it is gone or excluded. */
function skipReason(error: unknown): string | null {
  if (error instanceof DocumentExcludedError) return 'it has an ignore tag';
  return paperlessStatus(error) === 404 ? 'Paperless does not have it any more' : null;
}

async function handleDocument(
  document: DocumentReference,
  vocabulary: Vocabulary,
  source: ScanSource,
  customPrompt: string | null = null
): Promise<Outcome> {
  const work: Work = { document, vocabulary, source, customPrompt };
  return withDocument(document.id, async () => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        const outcome = await processOnce(work);
        await documentModel.completeRescanRequest(document.id);
        return outcome;
      } catch (error) {
        const reasonToSkip = skipReason(error);
        if (reasonToSkip) {
          console.log(`[INFO] Document ${document.id} is left alone: ${reasonToSkip}.`);
          await documentModel.setProcessingStatus(document.id, document.title, 'complete');
          await documentModel.completeRescanRequest(document.id);
          return { status: 'skipped', reason: reasonToSkip };
        }
        if (error instanceof ConnectionChangedError) {
          await documentModel.setProcessingStatus(document.id, document.title, 'complete');
          throw error;
        }
        const failure = classifyProviderFailure(error);
        const reason = failure === 'rejected' ? withModelNotice(errorMessage(error)) : errorMessage(error);
        console.error(`[ERROR] processing document ${document.id} (attempt ${attempt}/${config.maxRetries}):`, errorMessage(error));
        if (failure !== 'rejected' && attempt < config.maxRetries) {
          if (failure === 'unavailable') await sleep(waitBeforeRetry(attempt, error));
          continue;
        }
        await documentModel.setProcessingStatus(document.id, document.title, 'failed');
        // Nothing is wrong with this document, so a scan leaves it for the next
        // one. A webhook or upload has no next run: there it must show up as failed.
        if (failure !== 'rejected' || source === 'webhook' || source === 'upload') {
          await documentModel.addFailedDocument(document.id, document.title, 'ai_failed', 'ai', reason);
          await documentModel.completeRescanRequest(document.id);
        }
        return { status: 'failed', error: reason, ...(failure === 'document' ? {} : { provider: failure }) };
      }
    }
  });
}

/**
 * Files a document somebody sent to a bot, under the same rules as a scan and
 * with that person's own Paperless token.
 */
export async function fileUploadedDocument(document: DocumentReference, { apiUrl, token }: { apiUrl: string; token: string }): Promise<Outcome> {
  applySavedSettings();
  return bindPaperless({ archive: archiveOf(apiUrl), automatic: true, token }, async () => handleDocument(document, await loadVocabulary(), 'upload'));
}

/** Add documents a user asked to scan again, which a trigger tag may hide. */
async function includeRequestedRescans(documents: DocumentReference[]): Promise<DocumentReference[]> {
  const merged = new Map(documents.map((document) => [Number(document.id), document]));
  for (const request of await documentModel.getPendingRescanRequests(500)) {
    const documentId = Number(request.document_id);
    if (!Number.isInteger(documentId) || merged.has(documentId)) continue;
    try {
      merged.set(documentId, await paperlessService.getDocument(documentId));
    } catch (error) {
      // Only a deleted document ends the request. Anything else is tried again.
      if ((error as { response?: { status?: number } })?.response?.status === 404) await documentModel.completeRescanRequest(documentId);
      else console.warn(`[WARN] Could not load requested rescan document ${documentId}:`, errorMessage(error));
    }
  }
  return [...merged.values()];
}

async function scan(source: ScanSource): Promise<ScanResult> {
  const result: ScanResult = { visible: 0, eligible: 0, processed: 0, stagedForReview: 0, skipped: 0, failed: 0, stopped: false };
  const [vocabulary, visible] = await Promise.all([loadVocabulary(), paperlessService.getAllDocuments()]);
  const documents = await includeRequestedRescans(visible);
  result.visible = documents.length;

  let providerFailures = 0;
  const handle = async (document: DocumentReference) => {
    if (await isAlreadyHandled(document.id)) {
      result.skipped += 1;
      return;
    }
    result.eligible += 1;
    let outcome: Outcome;
    try {
      outcome = await handleDocument(document, vocabulary, source);
    } catch (error) {
      if (!(error instanceof ConnectionChangedError)) throw error;
      result.eligible -= 1;
      result.stopped = true;
      result.error = error.message;
      return;
    }
    if (outcome.status === 'processed') result.processed += 1;
    else if (outcome.status === 'staged') result.stagedForReview += 1;
    else if (outcome.status === 'failed') result.failed += 1;
    else result.skipped += 1;

    providerFailures = outcome.provider ? providerFailures + 1 : outcome.status === 'skipped' ? providerFailures : 0;
    if (outcome.provider === 'rejected' || providerFailures >= PROVIDER_FAILURE_LIMIT) {
      result.stopped = true;
      result.error = outcome.error;
    }
  };

  // OpenAI Batch answers after hours, so these requests go out together.
  if (config.processingMode === 'batch') {
    await Promise.all(documents.map(handle));
    return result;
  }
  for (const document of documents) {
    if (scanControl.stopRequested) result.stopped = true;
    if (result.stopped) break;
    await handle(document);
  }
  return result;
}

/** Runs one scan, or returns null when another one is running. */
export async function runScan(source: ScanSource): Promise<ScanResult | null> {
  if (scanControl.running) return null;
  applySavedSettings();
  assertStillConnected();
  Object.assign(scanControl, { running: true, stopRequested: false, startedAt: new Date().toISOString(), source });
  const finish = (result: ScanResult) => { scanControl.last = { ...result, source, finishedAt: new Date().toISOString() }; };
  try {
    const result = await bindPaperless({ automatic: true }, () => scan(source));
    finish(result);
    console.log('[INFO] Document scan finished:', result);
    return result;
  } catch (error) {
    finish({ visible: 0, eligible: 0, processed: 0, stagedForReview: 0, skipped: 0, failed: 0, stopped: true, error: errorMessage(error) });
    throw error;
  } finally {
    Object.assign(scanControl, { running: false, stopRequested: false, startedAt: null, source: null });
  }
}

interface QueuedDocument { document: DocumentReference; customPrompt: string | null; paperless: ReturnType<typeof boundIdentity> }
const webhookQueue: QueuedDocument[] = [];
let webhookWorker: Promise<void> | null = null;

async function drainWebhookQueue() {
  let vocabulary: (Vocabulary & { generation: number }) | null = null;
  for (let next = webhookQueue.shift(); next; next = webhookQueue.shift()) {
    const { document, customPrompt, paperless } = next;
    applySavedSettings();
    try {
      await bindPaperless({ ...paperless, automatic: true }, async () => {
        const { generation } = paperless;
        if (vocabulary?.generation !== generation) vocabulary = { ...await loadVocabulary(), generation };
        await handleDocument(document, vocabulary, 'webhook', customPrompt);
      });
    } catch (error) {
      console.error(`[ERROR] Webhook document ${document.id} could not be processed:`, errorMessage(error));
      // The number belongs to a document of the other Paperless.
      if (error instanceof ConnectionChangedError) continue;
      await documentModel.addFailedDocument(document.id, document.title, 'ai_failed', 'ai', errorMessage(error));
    }
  }
}

function startWebhookWorker() {
  webhookWorker ||= drainWebhookQueue().finally(() => {
    webhookWorker = null;
    // One may have arrived after the last look at the queue.
    if (webhookQueue.length) startWebhookWorker();
  });
}

/** Queue a document announced by Paperless. Returns its place in the queue. */
export function enqueueWebhookDocument(document: DocumentReference, customPrompt: string | null = null): number {
  // Paperless can announce a document twice, for example added and updated.
  const paperless = boundIdentity();
  const waiting = webhookQueue.findIndex((entry) => entry.document.id === document.id && entry.paperless.generation === paperless.generation);
  if (waiting >= 0) webhookQueue[waiting] = { document, customPrompt, paperless };
  else webhookQueue.push({ document, customPrompt, paperless });
  const position = waiting >= 0 ? waiting + 1 : webhookQueue.length;
  startWebhookWorker();
  return position;
}

/** Resolves when no webhook document is waiting or being processed. */
export async function webhookQueueIdle(): Promise<void> {
  while (webhookWorker) await webhookWorker;
}
