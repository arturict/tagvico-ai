import axios from 'axios';
import { describeRefusedHost } from './connectionHint';
import { PAPERLESS_ACCEPT } from './paperlessApi';
import { assertMaySend, boundToken } from './paperlessConnection';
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
 * document reads it again first (see PaperlessService.writeDocument).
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

export function createPaperlessClient(baseURL: string, token: string, timeout: number, options: { maxContentLength?: number } = {}): AxiosClient {
  const client = axios.create({
    baseURL,
    timeout,
    ...options,
    headers: { Authorization: `Token ${token}`, Accept: PAPERLESS_ACCEPT }
  });
  client.interceptors.request.use((request) => {
    assertMaySend(baseURL, request.method);
    const memberToken = boundToken();
    if (memberToken) request.headers.set('Authorization', `Token ${memberToken}`);
    return request;
  });
  client.interceptors.response.use((response) => {
    // What was read from the old Paperless must not be used or cached for the new one.
    if (response.config.method === 'get') assertMaySend(baseURL, 'get');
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
