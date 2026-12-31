// services/paperlessConnection.ts
//
// Document ids only mean something inside one Paperless. This file makes sure
// that what was read from, or worked out for, one Paperless never reaches
// another one after the connection was changed in Settings:
//
// - bindPaperless() ties a piece of work (a request, a scan, a queued webhook)
//   to the Paperless it started with. The HTTP client asks assertMaySend()
//   before every request, so no caller has to remember the check.
// - assertMadeHere() does the same for what is stored: suggestions, snapshots,
//   approvals. It compares when they were made with when the connection changed.

import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveDataDirectory } from './dataDirectory';
import { runtimeEnvironmentValue } from './runtimeEnvironment';
import { PublicError } from './safeError';
import { getWriteMode } from './writeMode';

const config = require('../config/config');

export class ConnectionChangedError extends PublicError {
  constructor(message = 'Tagvico was connected to another Paperless in the meantime. Nothing was sent.') {
    super(message, 409);
    this.name = 'ConnectionChangedError';
  }
}

/** Thrown instead of an automatic change after somebody switched to "Review first". */
export class WriteModeChangedError extends PublicError {
  constructor() {
    super('The write mode is "Review first" now. Nothing was changed in Paperless.', 409);
    this.name = 'WriteModeChangedError';
  }
}

interface Binding {
  archive: string;
  /** True when no person asked for this change, so it needs the automatic write mode. */
  automatic?: boolean;
  /** Paperless token of a household member, instead of the saved one. */
  token?: string;
}

// Next.js may load this module once per route, so the storage lives on the process.
const shared = globalThis as typeof globalThis & { tagvicoPaperlessBinding?: AsyncLocalStorage<Binding> };
const bindings = shared.tagvicoPaperlessBinding ||= new AsyncLocalStorage<Binding>();

/** What identifies a Paperless: its address without the spelling differences. */
export function archiveOf(url: unknown): string {
  const text = String(url || '').trim().replace(/\/+$/, '').replace(/\/api$/i, '');
  if (!text) return '';
  try {
    const { protocol, host, pathname } = new URL(text);
    return `${protocol}//${host}${pathname.replace(/\/+$/, '')}`;
  } catch {
    return text;
  }
}

export function currentConnection(): { url: string; token: string } {
  return {
    url: runtimeEnvironmentValue('PAPERLESS_API_URL', config.paperless.apiUrl),
    token: runtimeEnvironmentValue('PAPERLESS_API_TOKEN', config.paperless.apiToken)
  };
}

export function currentArchive(): string {
  return archiveOf(currentConnection().url);
}

/** A short id of the connected Paperless, for a page that shows a document now and saves it later. */
export function connectionId(): string {
  return createHash('sha256').update(boundArchive()).digest('hex').slice(0, 16);
}

/** For a request that says which Paperless its document came from. Older callers do not say it. */
export function assertSameConnection(id: unknown): void {
  if (id !== undefined && id !== null && id !== connectionId()) throw new ConnectionChangedError('Tagvico was connected to another Paperless since this was loaded. Load it again. Nothing was saved.');
}

/** Everything `work` sends to Paperless goes to this Paperless or fails. */
export function bindPaperless<T>(binding: Partial<Binding>, work: () => T): T {
  // Work inside other work stays with the Paperless the outer one started with.
  return bindings.run({ archive: currentArchive(), ...bindings.getStore(), ...binding }, work);
}

/** The Paperless the running work belongs to. */
export function boundArchive(): string {
  return bindings.getStore()?.archive ?? currentArchive();
}

/** The household member's token this work runs with, or null. */
export function boundToken(): string | null {
  return bindings.getStore()?.token || null;
}

/** Called by every Paperless client before a request and after its answer. */
export function assertMaySend(baseURL: unknown, method: unknown): void {
  const binding = bindings.getStore();
  if (!binding) return;
  if (archiveOf(baseURL) !== binding.archive || currentArchive() !== binding.archive) throw new ConnectionChangedError();
  const reads = ['get', 'head'].includes(String(method || 'get').toLowerCase());
  if (binding.automatic && !reads && getWriteMode() !== 'automatic') throw new WriteModeChangedError();
}

/** For local records: what the running work stores must belong to the Paperless in use. */
export function assertStillConnected(): void {
  assertMaySend(boundArchive(), 'get');
}

// ---------------------------------------------------------------------------
// Stored records
// ---------------------------------------------------------------------------

interface Connection { archive: string; since: number }

const historyPath = () => path.join(resolveDataDirectory(), '.paperless-connections');

function connections(): Connection[] {
  try {
    const entries = JSON.parse(fs.readFileSync(historyPath(), 'utf8'));
    return Array.isArray(entries) ? entries : [];
  } catch {
    return [];
  }
}

/**
 * Notes when Tagvico was connected to which Paperless. The first entry starts
 * at 0, so records from before this file existed stay usable.
 */
export function noteConnection(): Connection[] {
  const known = connections();
  const archive = currentArchive();
  if (!archive || known.at(-1)?.archive === archive) return known;
  const next = [...known, { archive, since: known.length ? Date.now() : 0 }];
  const file = historyPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}`;
  fs.writeFileSync(temporary, JSON.stringify(next), { mode: 0o600 });
  fs.renameSync(temporary, file);
  return next;
}

/** SQLite writes UTC without a zone, which Date would read as local time. */
function timeOf(createdAt: unknown): number {
  const text = String(createdAt || '');
  return Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(text) ? `${text.replace(' ', 'T')}Z` : text);
}

/** True when this record was made while Tagvico was connected to the current Paperless. */
export function madeHere(createdAt: unknown): boolean {
  const known = noteConnection();
  if (known.length < 2) return true;
  const time = timeOf(createdAt);
  const connection = known.filter(({ since }) => since === 0 || since <= time).at(-1);
  return Number.isFinite(time) && connection?.archive === currentArchive();
}

/** `advice` says what to do instead, for example "Reject it and scan the document again." */
export function assertMadeHere(createdAt: unknown, record: string, advice: string): void {
  if (!madeHere(createdAt)) throw new ConnectionChangedError(`${record} belongs to another Paperless address than the one Tagvico uses now. ${advice}`);
}
