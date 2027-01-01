// services/paperlessWrite.ts
//
// How anything is changed in Paperless, for every client: the background work
// and the household members with their own token.
//
// - Documents are changed by changeDocument() only. It reads the document right
//   before the change and works from what it finds, so an edit somebody made in
//   the meantime stays. The HTTP client refuses any other change of a document.
// - Only fields that really change are sent.
// - When the answer to a change gets lost, nothing is simply sent again.
//   Somebody may have edited the entry since, so it is read first.

import type axios from 'axios';
import { outcomeUnknown } from './paperlessHttp';
import { PublicError } from './safeError';

type AxiosClient = ReturnType<typeof axios.create>;
export type PaperlessFields = Record<string, unknown>;
export interface NamedResource { id: number; name: string; [key: string]: unknown }

/**
 * A change that may not be tried again by itself: Paperless did not confirm it,
 * and the entry has a value now that is neither the old nor the new one, or it
 * cannot be read. What Paperless has stays, and a person decides.
 */
export class WriteConflictError extends PublicError {
  constructor(message: string) {
    super(message, 409);
    this.name = 'WriteConflictError';
  }
}

function comparable(field: string, value: unknown): string {
  if (field === 'tags') return JSON.stringify([...new Set((value as unknown[] || []).map(Number))].sort((a, b) => a - b));
  if (field === 'custom_fields') {
    const entries = (value as Array<{ field: unknown; value: unknown }> || []).map((entry) => [Number(entry.field), entry.value ?? null]);
    return JSON.stringify(entries.sort((a, b) => Number(a[0]) - Number(b[0])));
  }
  if (field === 'created') return String(value || '').slice(0, 10);
  return JSON.stringify(value ?? null);
}

/** The fields of `updates` whose value differs from the entry. */
export function changedFields(entry: PaperlessFields, updates: PaperlessFields): PaperlessFields {
  return Object.fromEntries(Object.entries(updates).filter(([field, value]) => value !== undefined
    // Paperless documents have no language. It would only count as a change every time.
    && !(field === 'language' && !(field in entry))
    && comparable(field, value) !== comparable(field, entry[field])));
}

/** True when both values mean the same to Paperless. */
export const sameValue = (field: string, a: unknown, b: unknown) => comparable(field, a) === comparable(field, b);

/** True when what the change was for is in `now`. For lists only the entries it added, changed or removed count. */
function arrived(field: string, before: unknown, wanted: unknown, now: unknown): boolean {
  if (field === 'tags') {
    const [old, target, current] = [before, wanted, now].map((list) => new Set((list as unknown[] || []).map(Number)));
    return [...target].every((id) => old.has(id) || current.has(id)) && [...old].every((id) => target.has(id) || !current.has(id));
  }
  if (field === 'custom_fields') {
    const [old, target, current] = [before, wanted, now].map((list) =>
      new Map((list as Array<{ field: unknown; value: unknown }> || []).map((entry) => [Number(entry.field), JSON.stringify(entry.value ?? null)])));
    return [...new Set([...old.keys(), ...target.keys()])].every((id) => old.get(id) === target.get(id) || current.get(id) === target.get(id));
  }
  return sameValue(field, wanted, now);
}

/**
 * Nobody knows whether this change arrived, so the entry is read once. Returns
 * it when the change is there. Throws the first error when nothing happened, so
 * the caller may start again from the current state, and a WriteConflictError
 * in every other case.
 */
async function settle(client: AxiosClient, path: string, before: PaperlessFields, patch: PaperlessFields, error: unknown): Promise<PaperlessFields> {
  let now: PaperlessFields;
  try {
    now = (await client.get(path)).data;
  } catch {
    throw new WriteConflictError(`Paperless did not confirm the change of ${path} and cannot be asked right now. Check it in Paperless before you repeat it.`);
  }
  const fields = Object.keys(patch);
  if (fields.every((field) => arrived(field, before[field], patch[field], now[field]))) return now;
  if (now.modified === before.modified && fields.every((field) => sameValue(field, before[field], now[field]))) throw error;
  throw new WriteConflictError('Somebody changed this in Paperless while Tagvico was writing. What Paperless has now was kept, and nothing was sent again.');
}

/** Changes one entry, such as `/tags/12/`, and returns it as Paperless has it now. `before` is the entry as just read. */
export async function writeChanges(client: AxiosClient, path: string, before: PaperlessFields, updates: PaperlessFields, request: object = {}): Promise<PaperlessFields> {
  const patch = changedFields(before, updates);
  if (!Object.keys(patch).length) return before;
  try {
    const { data } = await client.patch(path, patch, request);
    return data?.id ? data : { ...before, ...patch };
  } catch (error) {
    if (!outcomeUnknown(error)) throw error;
    return settle(client, path, before, patch, error);
  }
}

/** Reads a document and makes sure Tagvico may change it at this moment. */
async function readForChange(client: AxiosClient, documentId: number, evenIfExcluded: boolean): Promise<PaperlessFields> {
  const { assertMayProcess, hasIgnoreTags } = require('./filingRules') as typeof import('./filingRules');
  const read = async (): Promise<PaperlessFields> => (await client.get(`/documents/${documentId}/`)).data;
  let document = await read();
  if (!evenIfExcluded && hasIgnoreTags()) {
    const checked = new Set<unknown>();
    // Looking the tags up takes a moment, so the document is read again after it until no tag is new.
    while (!Array.isArray(document.tags) || document.tags.some((tag) => !checked.has(tag))) {
      await assertMayProcess(document);
      for (const tag of document.tags as unknown[]) checked.add(tag);
      document = await read();
    }
  }
  if (document.user_can_change === false) throw new PublicError('The Paperless account may not edit this document. Nothing was changed.', 409);
  return document;
}

export interface ChangeOptions {
  /** Only for what a person does to this one document by hand. An ignore tag keeps everything else away. */
  evenIfExcluded?: boolean;
}

/**
 * The only way to change a document. `change` gets the document as it is right
 * before the write and returns the new values. It cannot wait for anything, so
 * whatever needs a request, such as the id of a name, is looked up before.
 */
export async function changeDocument(
  client: AxiosClient,
  documentId: number | string,
  change: (current: PaperlessFields) => PaperlessFields,
  { evenIfExcluded = false }: ChangeOptions = {}
): Promise<{ before: PaperlessFields; after: PaperlessFields }> {
  const id = Number(documentId);
  const before = await readForChange(client, id, evenIfExcluded);
  const after = await writeChanges(client, `/documents/${id}/`, before, change(before), { checkedDocument: id });
  return { before, after };
}

/** Adds a note under the same rules. */
export async function addDocumentNote(client: AxiosClient, documentId: number, note: string): Promise<void> {
  await readForChange(client, documentId, false);
  await client.post(`/documents/${documentId}/notes/`, { note }, { checkedDocument: documentId } as object);
}

/**
 * The one of several entries with the same name to use: Paperless lets every
 * owner have their own "Invoice". What belongs to nobody is meant for everybody,
 * and after that the oldest one counts, so it is the same one every time.
 */
export function preferred<T extends { id: number; owner?: unknown }>(entries: T[]): T | null {
  const rank = (entry: T) => [entry.owner == null ? 0 : 1, Number(entry.id)];
  return [...entries].sort((a, b) => rank(a)[0] - rank(b)[0] || rank(a)[1] - rank(b)[1])[0] || null;
}

/** Exact name lookup, ignoring case. A partial search would only see its first page. */
export async function findByName(client: AxiosClient, path: string, name: string): Promise<NamedResource | null> {
  const response = await client.get(path, { params: { name__iexact: name, page_size: 100 } });
  return preferred(response.data?.results || []);
}

/**
 * Creates an entry, or returns the one that is already there. When the answer
 * gets lost, the name is looked up before anything is sent again.
 */
export async function createNamed(client: AxiosClient, path: string, values: { name: string; [key: string]: unknown }): Promise<NamedResource> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return (await client.post(path, values)).data;
    } catch (error) {
      const unknown = outcomeUnknown(error);
      if (!unknown && (error as { response?: { status?: number } }).response?.status !== 400) throw error;
      const existing = await findByName(client, path, values.name.trim());
      if (existing) return existing;
      if (!unknown || attempt === 2) throw error;
    }
  }
}

/** Deletes an entry. A lost answer counts as done when Paperless does not have the entry any more. */
export async function deleteEntry(client: AxiosClient, path: string): Promise<void> {
  try {
    await client.delete(path);
  } catch (error) {
    if (!outcomeUnknown(error)) throw error;
    const gone = await client.get(path).then(() => false, (readError) => readError?.response?.status === 404);
    if (!gone) throw error;
  }
}
