// services/paperlessWrite.ts
//
// How anything is changed in Paperless, for every client: the background work
// and the household members with their own token.
//
// - Only fields that really change are sent.
// - When the answer to a change gets lost, nothing is simply sent again.
//   Somebody may have edited the entry since, so it is read first.

import type axios from 'axios';
import { outcomeUnknown } from './paperlessHttp';
import { PublicError } from './safeError';

type AxiosClient = ReturnType<typeof axios.create>;
export type PaperlessFields = Record<string, unknown>;
export interface NamedResource { id: number; name: string; [key: string]: unknown }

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

/**
 * Changes one entry, such as `/documents/12/`, and returns it as Paperless has
 * it now. `before` is the entry as just read. When nobody knows whether the
 * change arrived, the entry is read: with the new values the write is done,
 * otherwise this throws and the caller has to start from the current state.
 */
export async function writeChanges(client: AxiosClient, path: string, before: PaperlessFields, updates: PaperlessFields): Promise<PaperlessFields> {
  const patch = changedFields(before, updates);
  if (!Object.keys(patch).length) return before;
  try {
    const { data } = await client.patch(path, patch);
    return data?.id ? data : { ...before, ...patch };
  } catch (error) {
    if (!outcomeUnknown(error)) throw error;
    let current: PaperlessFields;
    try {
      current = (await client.get(path)).data;
    } catch {
      throw new PublicError(`Paperless did not confirm the change of ${path} and cannot be asked right now. Check it in Paperless before you repeat it.`, 502);
    }
    if (Object.keys(changedFields(current, patch)).length) throw error;
    return current;
  }
}

/** Exact name lookup, ignoring case. A partial search would only see its first page. */
export async function findByName(client: AxiosClient, path: string, name: string): Promise<NamedResource | null> {
  const response = await client.get(path, { params: { name__iexact: name } });
  return response.data?.results?.[0] || null;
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
