// services/paperlessConnection.ts
//
// Document ids only mean something inside one Paperless. So one data folder
// belongs to exactly one Paperless: its address is stored in the same SQLite
// database as the records about its documents, with a number that grows every
// time a person confirms another address.
//
// - While the configured address is another one than the stored one, nothing is
//   read from or written to Paperless, no text goes to an AI provider and no
//   record about a document changes. A person has to say first whether it is the
//   same Paperless (see connectionQuestion.ts).
// - bindPaperless() ties a piece of work (a request, a scan, a queued webhook)
//   to the Paperless it started with. The HTTP client asks assertMaySend()
//   before every request and the database asks assertMayStore() before every
//   record, so no caller has to remember the check.

import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { runtimeEnvironmentValue } from './runtimeEnvironment';
import { errorText, PublicError } from './safeError';
import { getWriteMode } from './writeMode';

const config = require('../config/config');

export class ConnectionChangedError extends PublicError {
  constructor(message = 'Tagvico was connected to another Paperless in the meantime. Nothing was sent.', status = 409) {
    super(message, status);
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

/** One Paperless address, as confirmed the n-th time. */
interface Identity { archive: string; generation: number }

interface Binding extends Identity {
  /** True when no person asked for this change, so it needs the automatic write mode. */
  automatic?: boolean;
  /** Paperless token of a household member, instead of the saved one. */
  token?: string;
  /** Set while text is collected for an AI provider: the documents it may read (see modelGate.ts). */
  readable?: Set<number>;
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

/** The configured API address, whether or not it was entered with "/api", and its token. */
export function currentConnection(): { url: string; token: string } {
  const archive = currentArchive();
  return {
    url: archive && `${archive}/api`,
    token: runtimeEnvironmentValue('PAPERLESS_API_TOKEN', config.paperless.apiToken)
  };
}

export function currentArchive(): string {
  return archiveOf(runtimeEnvironmentValue('PAPERLESS_API_URL', config.paperless.apiUrl));
}

export type ConnectionState =
  | { status: 'none'; configured: '' }
  | { status: 'ok' | 'changed'; configured: string; stored: string; generation: number }
  | { status: 'unreadable'; configured: string };

const openQuestion = (stored: string, configured: string) => new ConnectionChangedError(
  `Tagvico is set to ${configured} now, but its records belong to ${stored}. Open Tagvico and choose whether this is the same Paperless. Until then nothing is processed or written.`
);
const unreadable = () => new ConnectionChangedError(
  'Tagvico cannot read which Paperless its records belong to, so nothing is processed or written. Restore documents.db from a backup and restart Tagvico.', 503
);

function validIdentity(address: unknown, generation: unknown): boolean {
  return typeof address === 'string' && address !== '' && Number.isSafeInteger(generation) && Number(generation) > 0;
}

/**
 * Which Paperless the records belong to, compared with the configured one. On
 * the first start with this version the configured address is taken over.
 */
export function connectionState(): ConnectionState {
  const configured = currentArchive();
  if (!configured) return { status: 'none', configured: '' };
  try {
    // Loaded late, because the database asks this module before it stores something.
    const documents = require('../models/document');
    const db = (documents.default || documents).getDatabase();
    const read = () => db.prepare('SELECT address, generation FROM paperless_identity WHERE id = 1').get();
    let row = read();
    if (!row) {
      db.prepare('INSERT OR IGNORE INTO paperless_identity (id, address) VALUES (1, ?)').run(configured);
      row = read();
    }
    if (!validIdentity(row?.address, row?.generation)) return { status: 'unreadable', configured };
    return { status: row.address === configured ? 'ok' : 'changed', configured, stored: row.address, generation: row.generation };
  } catch (error) {
    console.error('[ERROR] Reading which Paperless the records belong to:', errorText(error));
    return { status: 'unreadable', configured };
  }
}

/** Throws unless the records belong to the configured Paperless, and the running work too. */
export function assertStillConnected(): void {
  const state = connectionState();
  if (state.status === 'unreadable') throw unreadable();
  if (state.status === 'changed') throw openQuestion(state.stored, state.configured);
  const binding = bindings.getStore();
  if (!binding) return;
  if (binding.archive !== state.configured || (state.status === 'ok' && binding.generation !== state.generation)) throw new ConnectionChangedError();
}

/**
 * The same question for the database, which asks it before every change of a
 * record about a document and passes what paperless_identity says right now.
 */
export function assertMayStore(address: unknown, generation: unknown): void {
  if (address === null && generation === null) return;
  if (!validIdentity(address, generation)) throw unreadable();
  const configured = currentArchive();
  if (configured && configured !== address) throw openQuestion(String(address), configured);
  const binding = bindings.getStore();
  if (binding && configured && (binding.archive !== address || binding.generation !== generation)) throw new ConnectionChangedError();
}

/** A short id of the connected Paperless, for a page that shows a document now and saves it later. */
export function connectionId(): string {
  const { archive, generation } = boundIdentity();
  return createHash('sha256').update(`${archive} ${generation}`).digest('hex').slice(0, 16);
}

/** For a request that says which Paperless its document came from. Older callers do not say it. */
export function assertSameConnection(id: unknown): void {
  if (id !== undefined && id !== null && id !== connectionId()) throw new ConnectionChangedError('Tagvico was connected to another Paperless since this was loaded. Load it again. Nothing was sent or saved.');
}

/** The Paperless the running work belongs to, to go on with it later. */
export function boundIdentity(): Identity {
  const binding = bindings.getStore();
  if (binding) return { archive: binding.archive, generation: binding.generation };
  const state = connectionState();
  return { archive: state.configured, generation: 'generation' in state ? state.generation : 0 };
}

/** Everything `work` sends to Paperless goes to this Paperless or fails. */
export function bindPaperless<T>(binding: Partial<Binding>, work: () => T): T {
  // Work inside other work stays with the Paperless the outer one started with.
  return bindings.run({ ...boundIdentity(), ...bindings.getStore(), ...binding }, work);
}

/** The household member's token this work runs with, or null. */
export function boundToken(): string | null {
  return bindings.getStore()?.token || null;
}

/** The documents the running work may show to an AI provider, or null when it collects no text for one. */
export function readableDocuments(): Set<number> | null {
  return bindings.getStore()?.readable || null;
}

/** Called by every Paperless client before a request and after its answer. */
export function assertMaySend(baseURL: unknown, method: unknown): void {
  assertStillConnected();
  if (archiveOf(baseURL) !== currentArchive()) throw new ConnectionChangedError();
  const reads = ['get', 'head'].includes(String(method || 'get').toLowerCase());
  if (bindings.getStore()?.automatic && !reads && getWriteMode() !== 'automatic') throw new WriteModeChangedError();
}
