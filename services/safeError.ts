// services/safeError.ts
//
// What an error may tell the outside. Errors of HTTP clients and AI SDKs carry
// the whole request: the API key, and the prompt with the document text. JSON
// parsers quote the text they could not read. So an API answer, a stored reason
// and a log line all take their text from here.

import util from 'node:util';

/** An error whose message Tagvico wrote itself, for a person to read. */
export class PublicError extends Error {
  /** Next.js bundles this class more than once, so `instanceof` does not see every one of them. */
  readonly isPublic = true;

  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = 'PublicError';
  }
}

const MAX_LENGTH = 500;
const SECRET_NAME = /(?:KEY|TOKEN|SECRET|PASSWORD|TOTP)$/;

/** Replaces every saved credential, and anything that has the form of one. */
export function maskSecrets(text: string): string {
  let masked = text;
  for (const [name, value] of Object.entries(process.env)) {
    if (value && value.length >= 6 && SECRET_NAME.test(name)) masked = masked.split(value).join('[hidden]');
  }
  return masked
    .replace(/\b(Bearer|Token|Basic)\s+[\w.~+/=-]{8,}/gi, '$1 [hidden]')
    .replace(/\bsk-[\w-]{8,}/g, '[hidden]')
    .replace(/(\/\/)[^/\s:@]+:[^/\s@]+@/g, '$1[hidden]@');
}

/** The reason of a failure in one short line, without credentials or document text. */
export function errorText(error: unknown): string {
  if (error instanceof SyntaxError) return 'The answer could not be read.';
  const message = error instanceof Error || (error && typeof error === 'object' && 'message' in error)
    ? String((error as { message: unknown }).message)
    : String(error);
  const line = maskSecrets(message).replace(/\s+/g, ' ').trim();
  return line.length > MAX_LENGTH ? `${line.slice(0, MAX_LENGTH)}…` : line;
}

/** An error for a log: its reason and where it happened, never its properties. */
function errorForLog(error: Error): string {
  const frames = String(error.stack || '').split('\n').filter((line) => /^\s+at /.test(line)).slice(0, 8);
  return [`${error.name}: ${errorText(error)}`, ...frames].join('\n');
}

function forLog(value: unknown, depth = 0): unknown {
  if (value instanceof Error) return errorForLog(value);
  if (typeof value === 'string') return maskSecrets(value);
  if (!value || typeof value !== 'object') return value;
  if (depth < 3 && (Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype)) {
    return Array.isArray(value)
      ? value.map((entry) => forLog(entry, depth + 1))
      : Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, forLog(entry, depth + 1)]));
  }
  return maskSecrets(util.inspect(value, { depth: 2 }));
}

const METHODS = ['log', 'info', 'warn', 'error', 'debug'] as const;
const guarded = Symbol.for('tagvico.safeConsole');

/** Runs everything written to the console through the rules above, once per process. */
export function guardConsole(): void {
  const target = console as typeof console & { [guarded]?: boolean };
  if (target[guarded]) return;
  target[guarded] = true;
  for (const method of METHODS) {
    const write = console[method].bind(console);
    console[method] = (...values: unknown[]) => write(...values.map((value) => forLog(value)));
  }
}
