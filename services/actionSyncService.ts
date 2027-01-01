import crypto from 'node:crypto';
import * as actionCenter from '../models/actionCenter';
import { assertMayProcess, hasIgnoreTags } from './filingRules';
import { decryptSecret } from './secretBox';
import { bindPaperless, connectionId, currentConnection } from './paperlessConnection';
import { createPaperlessClient } from './paperlessHttp';
import { changeDocument, createNamed, deleteEntry, findByName, writeChanges } from './paperlessWrite';
import { errorText as errorMessage, PublicError } from './safeError';

const FIELDS = {
  caseId: { name: 'Tagvico Case ID', type: 'string' },
  status: { name: 'Tagvico Status', type: 'string' },
  due: { name: 'Tagvico Due', type: 'date' },
  assignee: { name: 'Tagvico Assignee', type: 'string' }
} as const;
const ACTION_TAG = 'tagvico/action';
const MAX_PAPERLESS_JSON_BYTES = 10 * 1024 * 1024;

type PaperlessResource = { id: number; name: string; [key: string]: unknown };

type PaperlessClient = ReturnType<typeof createPaperlessClient>;

function paperlessClient(token: string) {
  const { url } = currentConnection();
  if (!url || !token) throw new PublicError('Paperless credentials are not configured');
  return createPaperlessClient(url, token, 30_000, { maxContentLength: MAX_PAPERLESS_JSON_BYTES });
}

function clientFor(householdId: string, memberId: string | null) {
  const globalToken = currentConnection().token;
  let token = globalToken;
  if (memberId) {
    const member = actionCenter.getMemberSecretRecord(householdId, memberId);
    if (!member) throw new Error('Household member not found');
    if (member.paperless_token_encrypted) token = decryptSecret(String(member.paperless_token_encrypted));
    else if (String(member.role) !== 'owner') throw new Error('A personal Paperless token is required for this household member');
  }
  if (!token) throw new Error('Paperless credentials are not configured for this member');
  return paperlessClient(token);
}

function schemaClientFor(householdId: string, memberId: string | null) {
  const globalToken = currentConnection().token;
  return globalToken ? paperlessClient(globalToken) : clientFor(householdId, memberId);
}

async function ensureNamedResource(client: PaperlessClient, endpoint: string, name: string, body: Record<string, unknown>): Promise<PaperlessResource> {
  return await findByName(client, endpoint, name) || createNamed(client, endpoint, { name, ...body });
}

async function ensureSchema(client: PaperlessClient) {
  const fields: Record<string, PaperlessResource> = {};
  for (const [key, field] of Object.entries(FIELDS)) {
    fields[key] = await ensureNamedResource(client, '/custom_fields/', field.name, { data_type: field.type, extra_data: {} });
  }
  const tag = await ensureNamedResource(client, '/tags/', ACTION_TAG, { color: '#6d5dfc', text_color: '#ffffff' });
  return { fields, tag };
}

let schemaCache: { key: string; value: Promise<Awaited<ReturnType<typeof ensureSchema>>> } | null = null;
function schemaFor(householdId: string, memberId: string | null) {
  const key = `${connectionId()}|${currentConnection().url}`;
  if (!schemaCache || schemaCache.key !== key) {
    const value = ensureSchema(schemaClientFor(householdId, memberId));
    schemaCache = { key, value };
    void value.catch(() => { if (schemaCache?.value === value) schemaCache = null; });
  }
  return schemaCache.value;
}

function customFieldValue(document: Record<string, unknown>, fieldId: number) {
  const fields = Array.isArray(document.custom_fields) ? document.custom_fields : [];
  return (fields.find((entry: unknown) => typeof entry === 'object' && entry !== null && Number((entry as { field?: unknown }).field) === fieldId) as { value?: unknown } | undefined)?.value ?? null;
}

function fingerprint(value: unknown) {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export async function pushCase(householdId: string, caseId: string, memberId: string | null) {
  const action = actionCenter.getCase(householdId, caseId);
  if (!action) throw new Error('Action case not found');
  return bindPaperless({}, () => pushToPaperless(action, householdId, caseId, memberId));
}

async function pushToPaperless(action: NonNullable<ReturnType<typeof actionCenter.getCase>>, householdId: string, caseId: string, memberId: string | null) {
  try {
    const client = clientFor(householdId, memberId);
    const { fields, tag } = await schemaFor(householdId, memberId);
    const managedFields = [
      { field: fields.caseId.id, value: action.id },
      { field: fields.status.id, value: action.status },
      { field: fields.due.id, value: action.dueAt ? String(action.dueAt).slice(0, 10) : null },
      { field: fields.assignee.id, value: action.assignee_name || null }
    ];
    const managedIds = new Set(managedFields.map(({ field }) => field));
    // A person keeps this action, so it is synced for a document with an ignore tag too.
    const { after } = await changeDocument(client, action.paperlessDocumentId, (current) => ({
      custom_fields: [...(current.custom_fields as Array<{ field: number }> || []).filter(({ field }) => !managedIds.has(Number(field))), ...managedFields],
      tags: [...new Set([...(current.tags as number[] || []).map(Number), tag.id])]
    }), { evenIfExcluded: true });
    const currentFingerprint = fingerprint({ custom_fields: after.custom_fields, tags: after.tags });
    actionCenter.markSynced(householdId, caseId, currentFingerprint);
    actionCenter.addEvent(caseId, memberId, 'paperless.synced', { fingerprint: currentFingerprint });
    return { ok: true, documentId: action.paperlessDocumentId, fingerprint: currentFingerprint };
  } catch (error) {
    const message = errorMessage(error);
    actionCenter.markSynced(householdId, caseId, null, message);
    actionCenter.addEvent(caseId, memberId, 'paperless.sync_failed', { error: message });
    throw error;
  }
}

export async function pullCase(householdId: string, caseId: string, memberId: string | null) {
  const action = actionCenter.getCase(householdId, caseId);
  if (!action) throw new Error('Action case not found');
  return bindPaperless({}, () => pullFromPaperless(action, householdId, caseId, memberId));
}

async function pullFromPaperless(action: NonNullable<ReturnType<typeof actionCenter.getCase>>, householdId: string, caseId: string, memberId: string | null) {
  const client = clientFor(householdId, memberId);
  const { fields } = await schemaFor(householdId, memberId);
  const document = (await client.get(`/documents/${action.paperlessDocumentId}/`, { params: { fields: 'id,custom_fields,tags' } })).data as Record<string, unknown>;
  const statusValue = String(customFieldValue(document, fields.status.id) || '');
  const dueValue = customFieldValue(document, fields.due.id);
  const patch: Partial<actionCenter.ActionCaseInput> = {};
  if (['suggested', 'open', 'waiting', 'done', 'dismissed'].includes(statusValue) && statusValue !== action.status) patch.status = statusValue as actionCenter.CaseStatus;
  if ((dueValue || null) !== (action.dueAt ? String(action.dueAt).slice(0, 10) : null)) patch.dueAt = dueValue ? String(dueValue) : null;
  if (Object.keys(patch).length) actionCenter.updateCase(householdId, caseId, memberId, patch);
  const currentFingerprint = fingerprint({ custom_fields: document.custom_fields, tags: document.tags });
  actionCenter.markSynced(householdId, caseId, currentFingerprint);
  actionCenter.addEvent(caseId, memberId, 'paperless.pulled', { changed: Object.keys(patch), fingerprint: currentFingerprint });
  return { ok: true, changed: Object.keys(patch), case: actionCenter.getCase(householdId, caseId) };
}

export async function patchPaperlessDocument(householdId: string, memberId: string | null, documentId: number, patch: Record<string, unknown>) {
  const allowed = new Set(['title', 'tags', 'correspondent', 'document_type', 'language', 'custom_fields', 'created', 'owner']);
  const safePatch = Object.fromEntries(Object.entries(patch).filter(([key]) => allowed.has(key)));
  if (!Object.keys(safePatch).length) throw new Error('No supported Paperless fields were requested');
  const client = clientFor(householdId, memberId);
  const requested = Object.keys(safePatch);
  const select = (document: Record<string, unknown>) => Object.fromEntries(requested.map((key) => [key, document[key]]));
  const { before, after } = await changeDocument(client, documentId, () => safePatch);
  return { ok: true, documentId, changedFields: requested, before: select(before), after: select(after) };
}

/** Throws when the document has an ignore tag now. For proposals of the assistant, which a tag also stops. */
export async function assertDocumentAllowed(householdId: string, memberId: string | null, documentId: number) {
  // Without ignore tags an action stays possible while Paperless is away.
  if (!hasIgnoreTags()) return;
  const { data } = await clientFor(householdId, memberId).get(`/documents/${documentId}/`, { params: { fields: 'id,tags' } });
  await assertMayProcess(data);
}

export async function getPaperlessDocument(householdId: string, memberId: string | null, documentId: number) {
  const client = clientFor(householdId, memberId);
  const response = await client.get(`/documents/${documentId}/`, { params: { fields: 'id,title,created,modified,content,tags,correspondent,document_type,custom_fields' } });
  const document = response.data as Record<string, unknown>;
  if (typeof document.content === 'string' && document.content.length > 12_000) document.content = `${document.content.slice(0, 12_000)}\n[truncated]`;
  return document;
}

export async function searchPaperlessDocuments(householdId: string, memberId: string | null, query: string) {
  const client = clientFor(householdId, memberId);
  const response = await client.get('/documents/', { params: { query: String(query).slice(0, 300), page_size: 8, fields: 'id,title,created,modified' } });
  return Array.isArray(response.data?.results) ? response.data.results : [];
}

export async function countPaperlessDocuments(householdId: string, memberId: string | null) {
  const client = clientFor(householdId, memberId);
  const response = await client.get('/documents/', {
    params: { page_size: 1, fields: 'id' }
  });
  const count = Number(response.data?.count);
  return { count: Number.isSafeInteger(count) && count >= 0 ? count : 0 };
}

export async function listRecentPaperlessDocuments(
  householdId: string,
  memberId: string | null,
  limit = 8
) {
  const client = clientFor(householdId, memberId);
  const pageSize = Math.max(1, Math.min(20, Math.trunc(Number(limit) || 8)));
  const response = await client.get('/documents/', {
    params: {
      ordering: '-created',
      page_size: pageSize,
      fields: 'id,title,created,modified'
    }
  });
  return Array.isArray(response.data?.results) ? response.data.results : [];
}

export async function listPaperlessTags(
  householdId: string,
  memberId: string | null,
  query = '',
  limit = 100
) {
  const client = clientFor(householdId, memberId);
  const pageSize = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 100)));
  const response = await client.get('/tags/', {
    params: {
      ...(String(query).trim() ? { name__icontains: String(query).trim().slice(0, 200) } : {}),
      ordering: '-document_count,name',
      page_size: pageSize
    }
  });
  return Array.isArray(response.data?.results)
    ? response.data.results.map((tag: Record<string, unknown>) => ({
        id: Number(tag.id),
        name: String(tag.name || ''),
        color: tag.color ? String(tag.color) : null,
        textColor: tag.text_color ? String(tag.text_color) : null,
        documentCount: Math.max(0, Number(tag.document_count) || 0)
      })).filter((tag: { id: number; name: string }) => Number.isSafeInteger(tag.id) && tag.id > 0 && tag.name)
    : [];
}

/** Every tag with exactly this name: each owner can have their own. */
export async function paperlessTagsNamed(householdId: string, memberId: string | null, name: string): Promise<PaperlessResource[]> {
  const { data } = await clientFor(householdId, memberId).get('/tags/', { params: { name__iexact: name, page_size: 100 } });
  return data?.results || [];
}

function presentTag(tag: Record<string, unknown>) {
  return {
    id: Number(tag.id),
    name: String(tag.name || ''),
    color: tag.color ? String(tag.color) : null,
    textColor: tag.text_color ? String(tag.text_color) : null,
    documentCount: Math.max(0, Number(tag.document_count) || 0),
    matchingAlgorithm: tag.matching_algorithm ? Number(tag.matching_algorithm) : null,
    isInsensitive: Boolean(tag.is_insensitive)
  };
}

export async function getPaperlessTag(householdId: string, memberId: string | null, tagId: number) {
  return presentTag((await clientFor(householdId, memberId).get(`/tags/${tagId}/`)).data);
}

export async function createPaperlessTag(
  householdId: string,
  memberId: string | null,
  input: { name: string; color?: string; textColor?: string }
) {
  const client = clientFor(householdId, memberId);
  const name = String(input.name || '').trim();
  if (!name || name.length > 128) throw new Error('Tag name must contain 1 to 128 characters');
  const body = {
    name,
    ...(input.color ? { color: String(input.color).slice(0, 32) } : {}),
    ...(input.textColor ? { text_color: String(input.textColor).slice(0, 32) } : {})
  };
  return { ok: true, tag: presentTag(await createNamed(client, '/tags/', body)) };
}

export async function updatePaperlessTag(
  householdId: string,
  memberId: string | null,
  tagId: number,
  patch: { name?: string; color?: string; textColor?: string }
) {
  const client = clientFor(householdId, memberId);
  const safePatch = {
    ...(patch.name !== undefined ? { name: String(patch.name).trim().slice(0, 128) } : {}),
    ...(patch.color !== undefined ? { color: String(patch.color).slice(0, 32) } : {}),
    ...(patch.textColor !== undefined ? { text_color: String(patch.textColor).slice(0, 32) } : {})
  };
  if (safePatch.name !== undefined && !safePatch.name) throw new Error('Tag name cannot be empty');
  if (!Object.keys(safePatch).length) throw new Error('No supported tag fields were requested');
  const before = (await client.get(`/tags/${tagId}/`)).data as Record<string, unknown>;
  const after = await writeChanges(client, `/tags/${tagId}/`, before, safePatch);
  return { ok: true, tagId, before: presentTag(before), after: presentTag(after) };
}

export async function deletePaperlessTag(
  householdId: string,
  memberId: string | null,
  tagId: number,
  expected?: { name: string; documentCount: number }
) {
  const client = clientFor(householdId, memberId);
  const before = await getPaperlessTag(householdId, memberId, tagId);
  if (expected && (
    before.name !== expected.name
    || before.documentCount !== expected.documentCount
  )) {
    throw new Error(
      `Tag changed after approval: expected “${expected.name}” with ${expected.documentCount} linked documents, `
      + `found “${before.name}” with ${before.documentCount}. Review the deletion again.`
    );
  }
  await deleteEntry(client, `/tags/${tagId}/`);
  return { ok: true, tagId, deleted: before };
}

type ReconciliationResult = { checked: number; changed: number; failed: number };
let activeReconciliation: Promise<ReconciliationResult> | null = null;

async function runReconciliation(limit: number): Promise<ReconciliationResult> {
  const results = { checked: 0, changed: 0, failed: 0 };
  for (const target of actionCenter.listSyncTargets(limit)) {
    try {
      if (['pending', 'error'].includes(target.sync_status)) {
        await pushCase(target.household_id, target.case_id, target.member_id);
        results.checked += 1; results.changed += 1;
      } else {
        const result = await pullCase(target.household_id, target.case_id, target.member_id);
        results.checked += 1; results.changed += result.changed.length ? 1 : 0;
      }
    } catch { results.failed += 1; }
  }
  return results;
}

export async function reconcileAllCases(limit = 250) {
  if (activeReconciliation) return activeReconciliation;
  activeReconciliation = bindPaperless({}, () => runReconciliation(limit));
  try { return await activeReconciliation; }
  finally { activeReconciliation = null; }
}
