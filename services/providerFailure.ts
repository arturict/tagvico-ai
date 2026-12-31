/**
 * Tells a problem with one document from a problem with the AI provider.
 *
 * - `rejected`: the provider refuses every request until somebody changes a
 *   setting (wrong key, no credit, unknown model).
 * - `unavailable`: the provider is overloaded or cannot be reached. The same
 *   request may work later.
 * - `document`: everything else, for example an answer that is not usable.
 */
export type ProviderFailure = 'rejected' | 'unavailable' | 'document';

interface ErrorLike {
  message?: unknown;
  status?: unknown;
  statusCode?: unknown;
  code?: unknown;
  cause?: unknown;
  lastError?: unknown;
}

const REJECTED_STATUS = new Set([401, 402, 404, 410]);
const UNREACHABLE = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT', 'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET'
]);

const UNKNOWN_MODEL = /\b(?:unknown|no such|invalid|unsupported) model\b|\bmodel\b.{0,60}\b(?:not supported|not found|not available|no longer available|does not exist|was retired|deprecated)\b/i;

function fromStatus(status: number): ProviderFailure | null {
  if (REJECTED_STATUS.has(status)) return 'rejected';
  // 403 is not final: some providers use it for one document their content
  // filter refused.
  if (status === 403 || status === 408 || status === 429 || (status >= 500 && status < 600)) return 'unavailable';
  return status >= 400 && status < 500 ? 'document' : null;
}

export function classifyProviderFailure(error: unknown): ProviderFailure {
  let current: unknown = error;
  const messages: string[] = [];
  for (let depth = 0; current && depth < 6; depth += 1) {
    const { message, status, statusCode, code, cause, lastError } = current as ErrorLike;
    const known = fromStatus(Number(status ?? statusCode));
    // Several providers answer an unknown or retired model with HTTP 400.
    if (known === 'document' && UNKNOWN_MODEL.test(String(message ?? ''))) return 'rejected';
    if (known) return known;
    if (UNREACHABLE.has(String(code))) return 'unavailable';
    messages.push(typeof current === 'string' ? current : String(message ?? ''));
    current = lastError || cause;
  }
  // The Codex and Copilot runtimes and some services only pass on text.
  const text = messages.join('\n');
  const status = /\b(?:HTTP|status(?: code)?)[ :]+(\d{3})\b/i.exec(text);
  if (UNKNOWN_MODEL.test(text)) return 'rejected';
  if (status) return fromStatus(Number(status[1])) || 'document';
  if (/not configured|not signed in|not initialized|sign in again|invalid api key|choose an? .*model/i.test(text)) return 'rejected';
  if (/rate limit|too many requests|overloaded|timed? ?out|connection error|cannot connect|fetch failed/i.test(text)) return 'unavailable';
  return 'document';
}

/** How long the provider asked to wait, in milliseconds, or null. */
export function requestedWaitMs(error: unknown): number | null {
  let current: unknown = error;
  for (let depth = 0; current && depth < 6; depth += 1) {
    const { headers, responseHeaders, response, cause, lastError } = current as {
      headers?: unknown; responseHeaders?: unknown; response?: { headers?: unknown }; cause?: unknown; lastError?: unknown;
    };
    const source = headers || responseHeaders || response?.headers;
    const value = source instanceof Headers ? source.get('retry-after') : (source as Record<string, unknown> | undefined)?.['retry-after'];
    const seconds = value === null || value === undefined || value === '' ? NaN : Number(value);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
    current = lastError || cause;
  }
  return null;
}

/**
 * The answer of a provider service when it could not analyze a document. The
 * original error goes along as `cause` for classifyProviderFailure. It is never
 * logged: SDK errors contain the request with the document text.
 */
export function analysisFailure(error: unknown, provider = '') {
  const message = error instanceof Error ? error.message : String(error);
  return {
    document: { tags: [] as string[], correspondent: null },
    metrics: null,
    error: provider ? `${provider}: ${message}` : message,
    cause: error
  };
}
