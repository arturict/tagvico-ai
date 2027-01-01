import axios from 'axios';
import { describeRefusedHost } from './connectionHint';
import { PAPERLESS_ACCEPT } from './paperlessApi';
import { assertMaySend, boundToken, readableDocuments } from './paperlessConnection';
import { assertUsablePaperlessToken } from './retiredCredentials';
import { errorText as errorMessage } from './safeError';

type AxiosClient = ReturnType<typeof axios.create>;
interface RequestFailure {
  code?: string;
  config?: { method?: string; paperlessAttempt?: number; headers?: unknown };
  response?: { status?: number; headers?: Record<string, unknown>; data?: unknown };
  message?: string;
}

const MAX_ATTEMPTS = 3;
const MAX_WAIT_MS = 30_000;
/** Waits between attempts; tests set it to 0. */
export const paperlessRetry = { baseDelayMs: 500 };

const DROPPED_CONNECTION = new Set(['ECONNRESET', 'EPIPE', 'EAI_AGAIN']);
const TEMPORARY_STATUS = new Set([429, 502, 503, 504]);

/**
 * True when the same request may be sent again. Reading always may. A change
 * may already have happened when its answer got lost, and sending it again
 * could undo what somebody did in between. So only creating something that
 * Paperless certainly refused to handle is repeated here; whoever changes a
 * document reads it again first (see paperlessWrite.ts).
 */
function mayRepeat(error: RequestFailure): boolean {
  const method = String(error.config?.method || 'get').toLowerCase();
  const status = error.response?.status;
  if (method === 'post') return status === 429;
  if (method !== 'get') return false;
  return status ? TEMPORARY_STATUS.has(status) : DROPPED_CONNECTION.has(String(error.code));
}

/** True when a change may or may not have happened: no answer, or one that says nothing about it. */
export function outcomeUnknown(error: unknown): boolean {
  if (!axios.isAxiosError(error)) return false;
  return !error.response || error.response.status >= 500;
}

/** The HTTP status Paperless answered with, also when another error wraps it. AI providers are not meant. */
export function paperlessStatus(error: unknown): number | null {
  for (let current = error as { fromPaperless?: boolean; response?: { status?: number }; cause?: unknown } | null, depth = 0; current && depth < 6; depth += 1) {
    if (current.fromPaperless) return current.response?.status || null;
    current = current.cause as typeof current;
  }
  return null;
}

function waitBefore(attempt: number, error: RequestFailure): number {
  const seconds = Number(error.response?.headers?.['retry-after']);
  if (paperlessRetry.baseDelayMs && Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, MAX_WAIT_MS);
  return paperlessRetry.baseDelayMs * 3 ** (attempt - 1);
}

/**
 * Axios errors carry the request with its Authorization header, and errors are
 * printed to the console and the log files. Printing skips these properties;
 * code can still read them.
 */
function hideCredentials(error: unknown): void {
  if (!error || typeof error !== 'object') return;
  for (const target of [error, (error as { response?: unknown }).response]) {
    if (!target || typeof target !== 'object') continue;
    for (const key of ['config', 'request']) {
      if (key in target) Object.defineProperty(target, key, { enumerable: false });
    }
  }
}

/**
 * The checks below read the path, so a path has to be written in the one plain
 * way. A full address, `..`, `//` or `%64ocuments` would reach a document and
 * look like something else here.
 */
function assertPlainPath(request: { baseURL?: string; url?: string }, baseURL: string): void {
  if (request.baseURL === baseURL && /^\/?(?:[\w-]+\/)*[\w-]*(?:\?[^#]*)?$/.test(request.url || '')) return;
  throw new Error('Paperless is only asked by a plain path such as /documents/12/.');
}

/** The document an address is about, `null` for a list of documents, undefined for anything else. */
function documentPath(url: unknown): { id: number | null; part: string } | undefined {
  const [resource, first = '', second = ''] = String(url || '').split('?')[0].split('/').filter(Boolean);
  if (resource !== 'documents') return undefined;
  return /^\d+$/.test(first) ? { id: Number(first), part: second } : { id: null, part: first };
}

/**
 * Documents are changed by paperlessWrite.ts only, which reads them again first.
 * Uploading a new one is no change of a document.
 */
function assertKnownWrite(request: { method?: string; url?: string; checkedDocument?: number }): void {
  const target = documentPath(request.url);
  if (!target || ['get', 'head'].includes(String(request.method || 'get').toLowerCase()) || target.part === 'post_document') return;
  if (target.id === null || request.checkedDocument !== target.id) throw new Error('A document may only be changed through changeDocument().');
}

/** While text for an AI provider is collected, a document has to show its tags before anything else of it is read. */
function askForTags(request: { method?: string; url?: string; params?: { fields?: string } }): void {
  const readable = readableDocuments();
  const target = documentPath(request.url);
  if (!readable || !target || String(request.method || 'get').toLowerCase() !== 'get') return;
  if (target.id !== null && target.part) {
    if (!readable.has(target.id)) throw new Error('Read the document itself before a part of it goes to an AI provider.');
    return;
  }
  const fields = request.params?.fields;
  if (fields && !fields.split(',').includes('tags')) request.params = { ...request.params, fields: `${fields},tags` };
}

/** Takes documents with an ignore tag out of what is read for an AI provider. */
async function withoutExcluded(url: unknown, data: { results?: unknown; tags?: unknown } | null): Promise<void> {
  const readable = readableDocuments();
  const target = documentPath(url);
  if (!readable || !target || target.part || !data) return;
  const rules = require('./filingRules') as typeof import('./filingRules');
  if (target.id !== null) {
    await rules.assertMayProcess(data);
    readable.add(target.id);
  } else if (Array.isArray(data.results)) {
    data.results = await rules.withoutExcluded(data.results);
  }
}

export function createPaperlessClient(baseURL: string, token: string, timeout: number, { unsaved = false, ...options }: {
  maxContentLength?: number;
  /** For setup, which tries a connection before it is saved. */
  unsaved?: boolean;
} = {}): AxiosClient {
  const client = axios.create({
    baseURL,
    timeout,
    ...options,
    headers: { Authorization: `Token ${token}`, Accept: PAPERLESS_ACCEPT }
  });
  client.interceptors.request.use((request) => {
    assertPlainPath(request, baseURL);
    if (unsaved) return request;
    assertMaySend(baseURL, request.method);
    assertKnownWrite(request);
    askForTags(request);
    const memberToken = boundToken();
    assertUsablePaperlessToken(memberToken || token);
    if (memberToken) request.headers.set('Authorization', `Token ${memberToken}`);
    return request;
  });
  client.interceptors.response.use(async (response) => {
    if (!unsaved && response.config.method === 'get') {
      // What was read from the old Paperless must not be used or cached for the new one.
      assertMaySend(baseURL, 'get');
      await withoutExcluded(response.config.url, response.data);
    }
    return response;
  }, async (error: RequestFailure) => {
    const attempt = error.config?.paperlessAttempt || 1;
    if (error.config && attempt < MAX_ATTEMPTS && mayRepeat(error)) {
      await new Promise((resolve) => setTimeout(resolve, waitBefore(attempt, error)));
      error.config.paperlessAttempt = attempt + 1;
      return client.request(error.config as Parameters<AxiosClient['request']>[0]);
    }
    const refusedHost = describeRefusedHost(error.response?.status, error.response?.data, baseURL);
    if (refusedHost) error.message = refusedHost;
    hideCredentials(error);
    if (axios.isAxiosError(error)) Object.defineProperty(error, 'fromPaperless', { value: true });
    throw error;
  });
  return client;
}

/** What Paperless said about a failed request, short enough for a log line. */
export function paperlessErrorMessage(error: unknown): string {
  const message = errorMessage(error);
  const data = (error as { response?: { data?: unknown } } | null)?.response?.data;
  if (!data || Buffer.isBuffer(data) || data instanceof ArrayBuffer) return message;
  const detail = typeof data === 'string' ? data : JSON.stringify(data);
  return detail.trim().startsWith('<') ? message : `${message}: ${detail.slice(0, 300)}`;
}
