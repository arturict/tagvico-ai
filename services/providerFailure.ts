import { ConnectionChangedError } from './paperlessConnection';
import { PublicError } from './safeError';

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

export const UNKNOWN_MODEL = /\b(?:unknown|no such|invalid|unsupported) model\b|\bmodel\b.{0,60}\b(?:not supported|not found|not available|no longer available|does not exist|was retired|deprecated)\b/i;

function fromStatus(status: number): ProviderFailure | null {
  if (REJECTED_STATUS.has(status)) return 'rejected';
  // 403 is not final: some providers use it for one document their content
  // filter refused.
  if (status === 403 || status === 408 || status === 429 || (status >= 500 && status < 600)) return 'unavailable';
  return status >= 400 && status < 500 ? 'document' : null;
}

export function classifyProviderFailure(error: unknown): ProviderFailure {
  if (error instanceof ProviderError) return error.failure;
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
  if (error instanceof ProviderError) return error.retryAfterMs;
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

/** The HTTP status, the error code and Tagvico's own message somewhere in the chain of causes. */
function details(error: unknown) {
  let own = '';
  let status = 0;
  let code = '';
  let current: unknown = error;
  for (let depth = 0; current && depth < 6; depth += 1) {
    const source = current as ErrorLike;
    if (current instanceof PublicError) own ||= current.message;
    status ||= Number(source.status ?? source.statusCode) || 0;
    if (UNREACHABLE.has(String(source.code))) code ||= String(source.code);
    current = source.lastError || source.cause;
  }
  if (!status) status = Number(/\b(?:HTTP|status(?: code)?)[ :]+(\d{3})\b/i.exec(error instanceof Error ? error.message : String(error))?.[1]) || 0;
  return { own, status, code };
}

/**
 * Why the provider failed, in Tagvico's words. The provider's own words stay
 * out: they can repeat the key or the document.
 */
function describe(error: unknown, failure: ProviderFailure): string {
  const { own, status, code } = details(error);
  if (own) return own;
  const http = status ? ` (HTTP ${status})` : code ? ` (${code})` : '';
  if (status === 401) return `The AI provider refused the sign-in${http}. Check the key in Settings.`;
  if (status === 402) return `The AI provider asks for payment${http}. Check the credit of your account.`;
  if (status === 429) return `The AI provider is limiting requests right now${http}.`;
  if (failure === 'rejected') return `The AI provider does not offer the chosen model or address${http}. Check both in Settings.`;
  if (failure === 'unavailable') return status === 403
    ? `The AI provider refused this request${http}.`
    : `The AI provider could not be reached or did not answer in time${http}.`;
  if (error instanceof SyntaxError) return UNREADABLE_ANSWER;
  return status ? `The AI provider did not accept this request${http}.` : 'The AI provider could not handle this request.';
}

export const UNREADABLE_ANSWER = 'The AI provider gave an answer Tagvico cannot read.';

/** A failed AI request. It carries what Tagvico needs to go on and nothing of the request. */
export class ProviderError extends PublicError {
  constructor(message: string, readonly failure: ProviderFailure, readonly retryAfterMs: number | null = null) {
    super(message);
    this.name = 'ProviderError';
  }
}

export function providerError(error: unknown, provider = ''): ProviderError {
  // The provider was never asked, so this is no answer about the document. The
  // AI clients wrap what their fetch throws.
  let current: unknown = error;
  for (let depth = 0; current && depth < 6; depth += 1) {
    if (current instanceof ConnectionChangedError) throw current;
    current = (current as ErrorLike).lastError || (current as ErrorLike).cause;
  }
  if (error instanceof ProviderError) return error;
  const failure = classifyProviderFailure(error);
  const message = describe(error, failure);
  return new ProviderError(provider ? `${provider}: ${message}` : message, failure, requestedWaitMs(error));
}

/** The model's JSON answer. The parser's message would quote the document, so it is left out. */
export function parseModelAnswer(text: unknown): Record<string, unknown> {
  const raw = String(text ?? '').replace(/```(?:json)?\n?/gi, '').trim();
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  let answer: unknown = null;
  if (start >= 0 && end > start) {
    try { answer = JSON.parse(raw.slice(start, end + 1)); } catch { /* reported below */ }
  }
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) throw new ProviderError(UNREADABLE_ANSWER, 'document');
  return answer as Record<string, unknown>;
}

/** The answer of a provider service when it could not analyze a document. */
export function analysisFailure(error: unknown, provider = '') {
  const { message, failure, retryAfterMs } = providerError(error, provider);
  return {
    document: { tags: [] as string[], correspondent: null },
    metrics: null,
    error: message,
    failure,
    retryAfterMs
  };
}
