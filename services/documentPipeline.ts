// services/documentPipeline.ts
//
// The one way a document goes from Paperless through the AI provider to a
// review suggestion or a Paperless update. Scheduled scans, "Scan now" and the
// webhook all use it, so they follow the same rules and never work on the same
// document at the same time.

import { modelNotice } from './modelLifecycle';
import { classifyProviderFailure, ProviderError, requestedWaitMs } from './providerFailure';
import type { ProviderFailure } from './providerFailure';
import { applySavedSettings } from './settingsRuntimeSync';
import { errorText as errorMessage } from './safeError';

const config = require('../config/config');
const AIServiceFactory = require('./aiServiceFactory');
const documentModel = require('../models/document');
const historyService = require('./historyService');
const paperlessService = require('./paperlessService');
const reviewService = require('./reviewService');
const tagGroupService = require('./tagGroupService');
const { buildUpdateData } = require('./documentUpdateService');
const { compareMetadata } = require('./metadataDiff');

export type ScanSource = 'scheduler' | 'startup' | 'manual' | 'webhook';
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
  scheduler: 'automatic', startup: 'automatic', manual: 'manual-scan', webhook: 'webhook'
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

async function saveToPaperless(documentId: number, analysis: Analysis, original: PaperlessDocument, content: string, source: ScanSource) {
  await documentModel.saveOriginalSnapshot(documentId, original);
  // The AI request can take minutes. Read the document again, so that changes
  // made in the meantime are kept.
  const before: PaperlessDocument = await paperlessService.getDocument(documentId);
  const updateData = await buildUpdateData(analysis, before, content);
  const after = await paperlessService.updateDocument(documentId, updateData, { current: before, throwOnError: true });
  const metrics = {
    promptTokens: analysis.metrics?.promptTokens || 0,
    completionTokens: analysis.metrics?.completionTokens || 0,
    totalTokens: analysis.metrics?.totalTokens || 0
  };
  const historySaved = historyService.addToHistory(
    documentId,
    Array.isArray(after.tags) ? after.tags : updateData.tags || [],
    after.title || updateData.title || null,
    analysis.document.correspondent || null,
    compareMetadata(before, after),
    { eventType: 'processed', source: HISTORY_SOURCES[source], metadata: after, metrics }
  );
  if (!historySaved) throw new Error(`Could not persist history for document ${documentId}`);
  const metricsSaved = await documentModel.addOpenAIMetrics(documentId, metrics.promptTokens, metrics.completionTokens, metrics.totalTokens);
  if (!metricsSaved) throw new Error(`Could not persist token metrics for document ${documentId}`);
  await documentModel.addProcessedDocument(documentId, after.title || updateData.title);
}

/** One attempt. Throws when the AI provider or Paperless fails. */
async function processOnce(document: DocumentReference, vocabulary: Vocabulary, source: ScanSource, customPrompt: string | null): Promise<Outcome> {
  if (await isAlreadyHandled(document.id)) return { status: 'skipped' };

  // Reserve before the paid request. The database allows one active review per
  // document, so a second worker stops here.
  const reviewMode = reviewService.isReviewModeEnabled();
  const reservation = reviewMode
    ? await reviewService.reserveSuggestion(document, HISTORY_SOURCES[source])
    : null;
  if (reviewMode && !reservation) return { status: 'skipped' };

  await documentModel.setProcessingStatus(document.id, document.title, 'processing');
  try {
    const original: PaperlessDocument = await paperlessService.getDocument(document.id);
    if (!original.user_can_change) {
      console.log(`[DEBUG] Document ${document.id} is not editable by the Tagvico user, skipping`);
      if (reservation) await reviewService.failSuggestion(reservation.id, 'document is not editable');
      await documentModel.setProcessingStatus(document.id, document.title, 'complete');
      return { status: 'skipped' };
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

    const policy = tagGroupService.getConfig();
    const analysis: Analysis = await AIServiceFactory.getService().analyzeDocument(
      content,
      policy.enabled ? policy.vocabulary : vocabulary.tags,
      vocabulary.correspondents,
      vocabulary.documentTypes,
      document.id,
      customPrompt,
      await analysisOptions()
    );
    if (analysis.error) throw new ProviderError(`Document analysis failed: ${analysis.error}`, analysis.failure || 'document', analysis.retryAfterMs);

    if (reservation) {
      const suggestion = await reviewService.stageSuggestion(reservation.id, { doc: original, analysis, originalData: original, content });
      if (!suggestion) throw new Error('Review reservation could not be staged');
    } else {
      await saveToPaperless(document.id, analysis, original, content, source);
    }
    await documentModel.setProcessingStatus(document.id, document.title, 'complete');
    return { status: reservation ? 'staged' : 'processed' };
  } catch (error) {
    if (reservation) await reviewService.failSuggestion(reservation.id, errorMessage(error));
    throw error;
  }
}

async function handleDocument(
  document: DocumentReference,
  vocabulary: Vocabulary,
  source: ScanSource,
  customPrompt: string | null = null
): Promise<Outcome> {
  return withDocument(document.id, async () => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        const outcome = await processOnce(document, vocabulary, source, customPrompt);
        await documentModel.completeRescanRequest(document.id);
        return outcome;
      } catch (error) {
        const failure = classifyProviderFailure(error);
        const reason = failure === 'rejected' ? withModelNotice(errorMessage(error)) : errorMessage(error);
        console.error(`[ERROR] processing document ${document.id} (attempt ${attempt}/${config.maxRetries}):`, errorMessage(error));
        if (failure !== 'rejected' && attempt < config.maxRetries) {
          if (failure === 'unavailable') await sleep(waitBeforeRetry(attempt, error));
          continue;
        }
        await documentModel.setProcessingStatus(document.id, document.title, 'failed');
        // Nothing is wrong with this document, so a scan leaves it for the next
        // one. A webhook has no next run: there it must show up as failed.
        if (failure !== 'rejected' || source === 'webhook') {
          await documentModel.addFailedDocument(document.id, document.title, 'ai_failed', 'ai', reason);
          await documentModel.completeRescanRequest(document.id);
        }
        return { status: 'failed', error: reason, ...(failure === 'document' ? {} : { provider: failure }) };
      }
    }
  });
}

/**
 * Lets a companion bot file one upload without a scan or webhook working on
 * the same document. Returns null when Tagvico already handled it.
 */
export async function fileUploadedDocument<T extends { title: string; complete: boolean }>(
  documentId: number,
  file: () => Promise<T>
): Promise<T | null> {
  return withDocument(documentId, async () => {
    if (await isAlreadyHandled(documentId)) return null;
    const result = await file();
    // Otherwise the next scan would pay for and write the same fields again.
    if (result.complete) await documentModel.addProcessedDocument(documentId, result.title);
    return result;
  });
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
    const outcome = await handleDocument(document, vocabulary, source);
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
  Object.assign(scanControl, { running: true, stopRequested: false, startedAt: new Date().toISOString(), source });
  const finish = (result: ScanResult) => { scanControl.last = { ...result, source, finishedAt: new Date().toISOString() }; };
  try {
    const result = await scan(source);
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

interface QueuedDocument { document: DocumentReference; customPrompt: string | null }
const webhookQueue: QueuedDocument[] = [];
let webhookWorker: Promise<void> | null = null;

async function drainWebhookQueue() {
  let vocabulary: Vocabulary | null = null;
  for (let next = webhookQueue.shift(); next; next = webhookQueue.shift()) {
    const { document, customPrompt } = next;
    applySavedSettings();
    try {
      vocabulary ||= await loadVocabulary();
      await handleDocument(document, vocabulary, 'webhook', customPrompt);
    } catch (error) {
      console.error(`[ERROR] Webhook document ${document.id} could not be processed:`, errorMessage(error));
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
  const waiting = webhookQueue.findIndex((entry) => entry.document.id === document.id);
  if (waiting >= 0) webhookQueue[waiting] = { document, customPrompt };
  else webhookQueue.push({ document, customPrompt });
  const position = waiting >= 0 ? waiting + 1 : webhookQueue.length;
  startWebhookWorker();
  return position;
}

/** Resolves when no webhook document is waiting or being processed. */
export async function webhookQueueIdle(): Promise<void> {
  while (webhookWorker) await webhookWorker;
}
