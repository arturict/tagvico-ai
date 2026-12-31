import axios from 'axios';
import { describeRefusedHost } from './connectionHint';
import { PAPERLESS_ACCEPT } from './paperlessApi';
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
 * True when the same request may work a moment later. Creating something is
 * repeated only if Paperless said it did not handle the request, so a lost
 * answer can never create a second object.
 */
function isTemporary(error: RequestFailure): boolean {
  const creates = String(error.config?.method || 'get').toLowerCase() === 'post';
  const status = error.response?.status;
  if (status) return creates ? status === 429 || status === 503 : TEMPORARY_STATUS.has(status);
  return !creates && DROPPED_CONNECTION.has(String(error.code));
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

export function createPaperlessClient(baseURL: string, token: string, timeout: number): AxiosClient {
  const client = axios.create({
    baseURL,
    timeout,
    headers: {
      Authorization: `Token ${token}`,
      Accept: PAPERLESS_ACCEPT,
      'Content-Type': 'application/json'
    }
  });
  client.interceptors.response.use(undefined, async (error: RequestFailure) => {
    const attempt = error.config?.paperlessAttempt || 1;
    if (error.config && attempt < MAX_ATTEMPTS && isTemporary(error)) {
      await new Promise((resolve) => setTimeout(resolve, waitBefore(attempt, error)));
      error.config.paperlessAttempt = attempt + 1;
      return client.request(error.config as Parameters<AxiosClient['request']>[0]);
    }
    const refusedHost = describeRefusedHost(error.response?.status, error.response?.data, baseURL);
    if (refusedHost) error.message = refusedHost;
    hideCredentials(error);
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
