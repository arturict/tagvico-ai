// services/paperlessConnection.ts
//
// Document ids only mean something inside one Paperless. So one data folder
// belongs to exactly one Paperless: its address is stored in the same SQLite
// database as the records about its documents, with a random connection id. A
// new id is made every time a person confirms an address, so none is ever used
// for two of them.
//
// - While the configured address is another one than the stored one, nothing is
//   read from or written to Paperless, no text goes to an AI provider and no
//   record about a document changes. A person has to say first whether it is the
//   same Paperless (see connectionQuestion.ts).
// - bindPaperless() ties a piece of work (a request, a scan, a queued webhook)
//   to the Paperless it started with. The HTTP client asks assertMaySend()
//   before every request and the database asks assertMayStore() before every
//   record, so no caller has to remember the check.
// - A page may be older than that. So everything it can act on comes with the
//   connection id, and a request that acts on it has to send the id back (see
//   assertSameConnection()).

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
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

/** One Paperless address, as confirmed this one time. */
interface Identity { archive: string; connection: string }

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

/** `stored` is null when nobody can tell any more which Paperless the records belong to. */
export type ConnectionState =
  | { status: 'none'; configured: ''; connection: string }
  | { status: 'ok' | 'changed'; configured: string; stored: string | null; connection: string }
  | { status: 'unreadable'; configured: string; connection: '' };

const openQuestion = (stored: string | null, configured: string) => new ConnectionChangedError(
  stored
    ? `Tagvico is set to ${configured} now, but its records belong to ${stored}. Open Tagvico and choose whether this is the same Paperless. Until then nothing is processed or written.`
    : `Tagvico cannot tell any more whether its records belong to ${configured}. Open Tagvico and choose whether this is the same Paperless as before. Until then nothing is processed or written.`
);
const unreadable = () => new ConnectionChangedError(
  'Tagvico cannot read which Paperless its records belong to, so nothing is processed or written. Restore documents.db from a backup and restart Tagvico.', 503
);

/** A connection id nobody had before. */
export const newConnection = (): string => randomBytes(16).toString('hex');

const isConnection = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);

/**
 * Which Paperless the records belong to, compared with the configured one. The
 * address in paperless_identity is
 *
 * - the address the database was created or updated with, or a person confirmed;
 * - empty when no Paperless was configured at that time. The first configured
 *   address is taken over, because there are no records yet;
 * - NULL when that is not known: the row got lost, or there are records after
 *   all. Then a person has to say it.
 */
export function connectionState(): ConnectionState {
  const configured = currentArchive();
  try {
    // Loaded late, because the database asks this module before it stores something.
    const loaded = require('../models/document');
    const documents = loaded.default || loaded;
    const db = documents.getDatabase();
    const read = () => db.prepare('SELECT address, connection FROM paperless_identity WHERE id = 1').get();
    let row = read();
    if (!row) {
      db.prepare('INSERT OR IGNORE INTO paperless_identity (id, address, connection) VALUES (1, NULL, ?)').run(newConnection());
      row = read();
    }
    if (row.address === '' && configured) {
      db.prepare("UPDATE paperless_identity SET address = ? WHERE id = 1 AND address = ''").run(documents.hasPaperlessRecords() ? null : configured);
      row = read();
    }
    const { address: stored, connection } = row;
    if (!isConnection(connection) || (stored !== null && typeof stored !== 'string')) return { status: 'unreadable', configured, connection: '' };
    if (!configured) return { status: 'none', configured: '', connection };
    return { status: stored === configured ? 'ok' : 'changed', configured, stored, connection };
  } catch (error) {
    console.error('[ERROR] Reading which Paperless the records belong to:', errorText(error));
    return { status: 'unreadable', configured, connection: '' };
  }
}

/** Throws unless the records belong to the configured Paperless, and the running work too. */
export function assertStillConnected(): void {
  const state = connectionState();
  if (state.status === 'unreadable') throw unreadable();
  if (state.status === 'changed') throw openQuestion(state.stored, state.configured);
  const binding = bindings.getStore();
  if (binding && (binding.archive !== state.configured || binding.connection !== state.connection)) throw new ConnectionChangedError();
}

/**
 * The same question for the database, which asks it before every change of a
 * record about a document and passes what paperless_identity says right now.
 */
export function assertMayStore(address: unknown, connection: unknown): void {
  const configured = currentArchive();
  if (!configured) return;
  if (connection !== null && !isConnection(connection)) throw unreadable();
  // An empty address is taken over by connectionState(), which runs before any work with Paperless.
  if (connection === null || address !== configured) throw openQuestion(address ? String(address) : null, configured);
  const binding = bindings.getStore();
  if (binding && (binding.archive !== configured || binding.connection !== connection)) throw new ConnectionChangedError();
}

/** The connection id the running work belongs to. Everything a person can act on later is handed out with it. */
export function connectionId(): string {
  return boundIdentity().connection;
}

/**
 * For every request that acts on something a page or a program got earlier. It
 * has to send the connection id that came with it: document 12 and suggestion 5
 * are others in another Paperless. Nothing said never means "the current one".
 */
export function assertSameConnection(...said: unknown[]): void {
  if (connectionState().status === 'unreadable') throw unreadable();
  const ids = said.filter((id) => id !== undefined && id !== null && id !== '');
  if (!ids.length) throw new ConnectionChangedError('This request does not say which Paperless it was made for. Reload the page and try again. Programs send the "connection" they got with the record. Nothing was sent or saved.');
  if (ids.some((id) => id !== connectionId())) throw new ConnectionChangedError('Tagvico was connected to another Paperless since this was loaded. Reload the page and try again. Nothing was sent or saved.');
}

/** The Paperless the running work belongs to, to go on with it later. */
export function boundIdentity(): Identity {
  const binding = bindings.getStore();
  if (binding) return { archive: binding.archive, connection: binding.connection };
  const { configured, connection } = connectionState();
  return { archive: configured, connection };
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
