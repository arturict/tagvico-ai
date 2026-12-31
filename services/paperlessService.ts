// services/paperlessService.js
import axios from 'axios';
import { archiveOf, boundToken, currentConnection } from './paperlessConnection';
import { createPaperlessClient, paperlessErrorMessage } from './paperlessHttp';
import { createNamed, deleteEntry, findByName, writeChanges } from './paperlessWrite';
import { errorText as errorMessage, PublicError } from './safeError';
 
const config = require('../config/config');
 
const { parseLocalizedDate } = require('./ocrNormalizer');
const triggerTagPolicy = require('./triggerTagPolicy');
 
const { compareMetadata } = require('./metadataDiff');
const { mayCreate } = require('./filingRules');

type AxiosClient = ReturnType<typeof axios.create>;
interface NamedResource { id: number; name: string; [key: string]: unknown }
interface ScannableDocument { id: number; title: string; created?: string; tags?: number[]; owner?: number | null }
interface ProcessingOptions { restrictToExistingTags?: boolean }
interface DocumentUpdate { [key: string]: unknown; tags?: number[]; title?: string; created?: string; correspondent?: unknown }
const MAX_THUMBNAIL_BYTES = 10 * 1024 * 1024;
const PAPERLESS_REQUEST_TIMEOUT_MS = 15_000;
// Names are small, so one page can hold many. Documents stay at 100 because
// Paperless checks permissions for each one, which is slow on small servers.
const NAMES_PAGE_SIZE = 250;
const DOCUMENTS_PAGE_SIZE = 100;
function errorResponse(error: unknown): { status?: number; headers?: unknown; data?: Record<string, unknown> } {
  if (typeof error === 'object' && error !== null && 'response' in error) {
    return (error as { response?: { status?: number; headers?: unknown; data?: Record<string, unknown> } }).response ?? {};
  }
  return {};
}

/** A deleted tag stays in the history, so look for an unknown one at most this often. */
const DISPLAY_REFRESH_MS = 30_000;

class PaperlessService {
  client: AxiosClient;
  /** Address and token the client was made for; null for a client set from outside. */
  connection: string | null;
  tagCache: Map<string, NamedResource>;
  customFieldCache: Map<string, NamedResource>;
  lastTagRefresh: number;
  CACHE_LIFETIME: number;

  constructor() {
    this.client = null as unknown as AxiosClient;
    this.connection = null;
    this.tagCache = new Map();
    this.customFieldCache = new Map();
    this.lastTagRefresh = 0;
    this.CACHE_LIFETIME = (config.tagCacheTtlSeconds || 300) * 1000;
  }

  reset() {
    this.client = null as unknown as AxiosClient;
    this.connection = null;
    this.tagCache.clear();
    this.customFieldCache.clear();
    this.lastTagRefresh = 0;
  }

  /** Makes sure the client belongs to the connection that is saved right now. */
  initialize() {
    const { url, token } = currentConnection();
    const connection = `${archiveOf(url)}|${token}`;
    if ((this.client as AxiosClient | null) && (this.connection === null || this.connection === connection)) return;
    this.reset();
    if (!url || !token) return;
    this.client = createPaperlessClient(url, token, PAPERLESS_REQUEST_TIMEOUT_MS);
    this.connection = connection;
  }

  /** Cached names, except for work with a member's token: they may not see every tag. */
  cached(cache: Map<string, NamedResource>, name: string): NamedResource | undefined {
    return boundToken() ? undefined : cache.get(name);
  }

  remember(cache: Map<string, NamedResource>, name: string, entry: NamedResource) {
    if (!boundToken()) cache.set(name, entry);
  }

  /** The date as Paperless expects it, or null when the text is not a date. */
  normalizeDocumentDate(value: unknown): string | null {
    return parseLocalizedDate(String(value || ''));
  }

  /**
   * Every entry of a Paperless list. Throws when a page cannot be read, so a
   * partial list is never mistaken for a complete one. `exact` also compares
   * with the number Paperless reports, for lists that decide about deleting.
   */
  async listAll(path: string, params: Record<string, string | number> = {}, { exact = false } = {}): Promise<NamedResource[]> {
    this.initialize();
    if (!this.client) throw new PublicError('Paperless is not connected yet.');
    const entries: NamedResource[] = [];
    for (let page = 1; ; page += 1) {
      const { data } = await this.client.get(path, { params: { page_size: NAMES_PAGE_SIZE, ...params, page } });
      if (!Array.isArray(data?.results)) throw new PublicError(`Paperless returned an unexpected answer for ${path}`);
      for (const entry of data.results) entries.push(entry);
      if (data.next) continue;
      const ids = new Set(entries.map((entry) => Number(entry.id)).filter((id) => Number.isSafeInteger(id) && id > 0));
      if (exact && (ids.size !== entries.length || ids.size !== data.count)) {
        throw new PublicError(`Paperless reports ${data.count} entries for ${path} but listed ${ids.size}. Try again later.`);
      }
      return entries;
    }
  }

  async getThumbnailImage(documentId: number | string) {
    this.initialize();
    try { 
      const response = await this.client.get(`/documents/${documentId}/thumb/`, {
        responseType: 'arraybuffer',
        maxContentLength: MAX_THUMBNAIL_BYTES,
        timeout: 30_000
      });

      if (response.data && response.data.byteLength > 0) {      
        return Buffer.from(response.data);
      }
      
      console.warn(`[DEBUG] No thumbnail data for document ${documentId}`);
      return null;
    } catch (error) {
      console.error(`[ERROR] fetching thumbnail for document ${documentId}:`, errorMessage(error));
      return null; // Analysis goes on with the text alone.
    }
  }


  // Aktualisiert den Tag-Cache, wenn er älter als CACHE_LIFETIME ist
  async ensureTagCache() {
    this.initialize();
    if (boundToken()) return;
    const now = Date.now();
    if (this.tagCache.size === 0 || (now - this.lastTagRefresh) > this.CACHE_LIFETIME) {
      await this.refreshTagCache();
    }
  }

  /**
   * Tags for display, without asking Paperless every time. Pass the ids that
   * are about to be shown: one the cache does not know yet refreshes it.
   */
  async cachedTags(shownIds: number[] = []): Promise<NamedResource[]> {
    this.initialize();
    await this.ensureTagCache();
    const tags = [...this.tagCache.values()];
    const known = new Set(tags.map((tag) => tag.id));
    const outdated = Date.now() - this.lastTagRefresh > DISPLAY_REFRESH_MS;
    if (!outdated || shownIds.every((id) => known.has(id))) return tags;
    await this.refreshTagCache();
    return [...this.tagCache.values()];
  }

  clearTagCache() {
    this.tagCache.clear();
    this.lastTagRefresh = 0;
  }

  async refreshTagCache() {
    const tags = await this.listAll('/tags/');
    this.tagCache = new Map(tags.map((tag) => [tag.name.toLowerCase(), tag]));
    this.lastTagRefresh = Date.now();
    console.log(`[DEBUG] Tag cache refreshed. Found ${this.tagCache.size} tags.`);
  }

  async initializeWithCredentials(apiUrl: string, apiToken: string) {
    this.reset();
    this.client = createPaperlessClient(apiUrl, apiToken, PAPERLESS_REQUEST_TIMEOUT_MS);
    // Setup tries a connection before it is saved, so it stays until reset().
    this.connection = null;

    // Test the connection against a versioned, authenticated endpoint. The API
    // root redirects to the HTML schema view, which rejects a strict versioned
    // Accept header with 406 and would report a healthy instance as broken.
    try {
      await this.client.get('/ui_settings/');
      return true;
    } catch (error) {
      console.error('[ERROR] Failed to initialize with credentials:', errorMessage(error));
      this.reset();
      return false;
    }
  }

  async createCustomFieldSafely(fieldName: string, fieldType: string, default_currency?: string): Promise<NamedResource> {
    const field = await this.createNamed('/custom_fields/', {
      name: fieldName,
      data_type: fieldType,
      extra_data: { default_currency: default_currency || null }
    });
    this.remember(this.customFieldCache, fieldName.toLowerCase(), field);
    return field;
  }

  /**
   * The custom-field values of a document. Throws when they cannot be read:
   * Paperless replaces the whole list on every write, so an empty answer here
   * would delete the values that are already there.
   */
  async getExistingCustomFields(documentId: number | string) {
    this.initialize();
    const response = await this.client.get(`/documents/${documentId}/`);
    return response.data.custom_fields || [];
  }

  async findExistingCustomField(fieldName: string) {
    const normalizedName = fieldName.toLowerCase();
    this.initialize();

    const cachedField = this.cached(this.customFieldCache, normalizedName);
    if (cachedField) {
      console.log(`[DEBUG] Found custom field ${cachedField.id} in the cache`);
      return cachedField;
    }

    try {
      const response = await this.client.get('/custom_fields/', {
        params: {
          name__iexact: normalizedName  // Case-insensitive exact match
        }
      });

      if (response.data.results.length > 0) {
        const foundField = response.data.results[0];
        console.log(`[DEBUG] Found custom field ${foundField.id}`);
        this.remember(this.customFieldCache, normalizedName, foundField);
        return foundField;
      }
    } catch (error) {
      console.warn('[ERROR] searching for a custom field:', errorMessage(error));
    }

    return null;
  }

  /** The tag with this name, or null when Paperless has none. Throws when Paperless cannot be asked. */
  async findExistingTag(tagName: string): Promise<NamedResource | null> {
    const normalizedName = tagName.trim().toLowerCase();
    this.initialize();
    const cachedTag = this.cached(this.tagCache, normalizedName);
    if (cachedTag) return cachedTag;

    const response = await this.client.get('/tags/', { params: { name__iexact: normalizedName } });
    const foundTag = response.data.results[0];
    if (!foundTag) return null;
    this.remember(this.tagCache, normalizedName, foundTag);
    return foundTag;
  }

  async createTagSafely(tagName: string): Promise<NamedResource> {
    const tag = await this.createNamed('/tags/', { name: tagName });
    this.remember(this.tagCache, tagName.trim().toLowerCase(), tag);
    return tag;
  }

  async deleteUnusedTag(tagId: number) {
    this.initialize();
    const response = await this.client.get(`/tags/${tagId}/`);
    const tag = response.data;
    if (Number(tag.document_count || 0) !== 0) throw new PublicError('Tag is assigned to documents');
    await deleteEntry(this.client, `/tags/${tagId}/`);
    this.clearTagCache();
    return tag;
  }

  async getTag(tagId: number) {
    this.initialize();
    if (!this.client) throw new Error('Paperless client not initialized');
    try {
      const response = await this.client.get(`/tags/${tagId}/`);
      return response.data as NamedResource;
    } catch (error) {
      if (errorResponse(error)?.status === 404) return null;
      throw error;
    }
  }

  /** Every document with this tag. Throws rather than returning a part of them. */
  async getDocumentsByTag(tagId: number) {
    const documents = await this.listAll('/documents/', { page_size: DOCUMENTS_PAGE_SIZE, fields: 'id,title,tags', tags__id__all: String(tagId) }, { exact: true });
    return documents.map(({ id, title, tags }) => ({
      id: Number(id),
      title: title ? String(title) : undefined,
      tags: Array.isArray(tags) ? tags.map(Number) : []
    }));
  }

  /**
   * Tag ids for these names. Missing tags are created unless the settings only
   * allow existing ones. A name Paperless refuses is reported in `errors`; when
   * Paperless cannot be asked this throws, so no tag gets lost without a word.
   */
  async processTags(tagNames: unknown, options: ProcessingOptions = {}) {
    await this.ensureTagCache();
    const existingOnly = options.restrictToExistingTags === true || !mayCreate('tags');
    const names = typeof tagNames === 'string' ? [tagNames] : Array.isArray(tagNames) ? tagNames : [];
    const tagIds = new Set<number>();
    /** Which id belongs to which name; skipped names are not in it. */
    const assigned: Array<{ name: string; id: number }> = [];
    const errors: Array<{ tagName: unknown; error: string }> = [];
    const seen = new Set<string>();

    const use = async (name: string, create: boolean) => {
      const tag = await this.findExistingTag(name) || (create ? await this.createTagSafely(name) : null);
      if (tag) tagIds.add(tag.id);
      else errors.push({ tagName: name, error: 'Tag does not exist and restrictions are enabled' });
      return tag;
    };
    const refusedName = (tagName: string, error: unknown) => {
      if (errorResponse(error).status !== 400) throw error;
      errors.push({ tagName, error: paperlessErrorMessage(error) });
    };

    for (const tagName of names) {
      if (!tagName || typeof tagName !== 'string') {
        errors.push({ tagName, error: 'Invalid tag name' });
        continue;
      }
      const key = tagName.toLowerCase().trim();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      try {
        const tag = await use(tagName, !existingOnly);
        if (tag) assigned.push({ name: tagName, id: tag.id });
      } catch (error) { refusedName(tagName, error); }
    }

    const processedTag = String(config.addAIProcessedTags || '').trim();
    if (names.length && config.addAIProcessedTag === 'yes' && processedTag) {
      try { await use(processedTag, true); } catch (error) { refusedName(processedTag, error); }
    }
    return { tagIds: [...tagIds], assigned, errors };
  }

  async getTags({ throwOnError = false }: { throwOnError?: boolean } = {}) {
    try {
      return await this.listAll('/tags/', { ordering: 'name' });
    } catch (error) {
      console.error('[ERROR] fetching tags:', errorMessage(error));
      if (throwOnError) throw error;
      return [];
    }
  }

  // Asking for one entry with one field: the answer carries the total anyway,
  // and a full page of documents would include their OCR text.
  async countOf(path: string) {
    this.initialize();
    try {
      const response = await this.client.get(path, { params: { page_size: 1, fields: 'id' } });
      return response.data.count;
    } catch (error) {
      console.error(`[ERROR] counting ${path}:`, errorMessage(error));
      return 0;
    }
  }

  async getTagCount() { return this.countOf('/tags/'); }

  async getCorrespondentCount() { return this.countOf('/correspondents/'); }

  async getDocumentCount() { return this.countOf('/documents/'); }

  async listCorrespondentsNames({ throwOnError = false }: { throwOnError?: boolean } = {}) {
    try {
      const correspondents = await this.listAll('/correspondents/', { fields: 'id,name' });
      return correspondents.map(({ id, name, document_count }) => ({ id, name, document_count }));
    } catch (error) {
      console.error('[ERROR] fetching correspondent names:', errorMessage(error));
      if (throwOnError) throw error;
      return [];
    }
  }

  async listDocumentTypesNames({ throwOnError = false }: { throwOnError?: boolean } = {}) {
    try {
      const documentTypes = await this.listAll('/document_types/', { fields: 'id,name' });
      return documentTypes.map(({ id, name }) => ({ id, name }));
    } catch (error) {
      console.error('[ERROR] fetching document type names:', errorMessage(error));
      if (throwOnError) throw error;
      return [];
    }
  }

  async listTagNames() {
    try {
      const tags = await this.listAll('/tags/');
      return tags.map(({ name, document_count }) => ({ name, document_count }));
    } catch (error) {
      console.error('[ERROR] fetching tag names:', errorMessage(error));
      return [];
    }
  }

  async tagIdsFor(names: string[]): Promise<number[]> {
    if (names.length) await this.ensureTagCache();
    const ids: number[] = [];
    for (const name of names) {
      const tag = await this.findExistingTag(name);
      if (tag) ids.push(Number(tag.id));
    }
    return ids;
  }

  /** The tags that keep a document away from Tagvico. Throws when they cannot be read. */
  async ignoredTagIds(): Promise<Set<number>> {
    return new Set(await this.tagIdsFor(triggerTagPolicy.parseTags(config.ignoreTags)));
  }

  /**
   * Every document a scan may work on. Throws when a page or a configured tag
   * cannot be read: without the ignore tags a scan would touch documents the
   * user excluded.
   */
  async getAllDocuments(): Promise<ScannableDocument[]> {
    this.initialize();
    if (!this.client) throw new Error('Paperless client not initialized');
    const ignored = await this.ignoredTagIds();
    const triggerPolicy = triggerTagPolicy.getPolicy(process.env);
    if (triggerPolicy.fellBackToAllDocuments) {
      console.warn('[WARN] Trigger-tag filtering was enabled without tags. Scanning all eligible documents instead.');
    }
    const params: Record<string, string | number> = {
      page_size: DOCUMENTS_PAGE_SIZE,
      fields: 'id,title,created,added,tags,correspondent,owner'
    };
    if (triggerPolicy.filterActive) {
      const triggerIds = await this.tagIdsFor(triggerPolicy.tags);
      if (!triggerIds.length) {
        console.warn('[WARN] None of the trigger tags exist in Paperless. Nothing to scan.');
        return [];
      }
      params.tags__id__in = triggerIds.join(',');
    }

    const documents = await this.listAll('/documents/', params) as unknown as ScannableDocument[];
    const eligible = ignored.size
      ? documents.filter((document) => !(document.tags || []).some((tag) => ignored.has(Number(tag))))
      : documents;
    console.log(`[DEBUG] Found ${eligible.length} documents.`);
    return eligible;
  }

  /** The id of every document. Throws when the list is not complete. */
  async getAllDocumentIdsUnfiltered(): Promise<number[]> {
    const documents = await this.listAll('/documents/', { page_size: DOCUMENTS_PAGE_SIZE, fields: 'id' }, { exact: true });
    return documents.map((document) => Number(document.id));
  }

  /** True only when Paperless itself says there is no such document. One it does not show us still exists. */
  async isDocumentGone(documentId: number): Promise<boolean> {
    this.initialize();
    if (!this.client) throw new PublicError('Paperless is not connected yet.');
    try {
      await this.client.get(`/documents/${documentId}/`, { params: { fields: 'id' } });
      return false;
    } catch (error) {
      const { status } = errorResponse(error);
      if (status === 404 || status === 403) return status === 404;
      throw error;
    }
  }

  async getCorrespondentNameById(correspondentId: number) {
    /**
     * Get the Name of a Correspondent by its ID.
     * 
     * @param   id  The id of the correspondent.
     * @returns    The name of the correspondent.
     */
    this.initialize();
    try {
      const response = await this.client.get(`/correspondents/${correspondentId}/`);
      return response.data;
    } catch (error) {
      console.error(`[ERROR] fetching correspondent ${correspondentId}:`, errorMessage(error));
      return null;
    }
  }
  
  // Aktualisierte getDocuments Methode
  async getDocuments() {
    return this.getAllDocuments();
  }

  async getDocumentContent(documentId: number | string) {
    this.initialize();
    const response = await this.client.get(`/documents/${documentId}/`);
    return response.data.content;
  }

  async getDocument(documentId: number | string, fields?: string) {
    this.initialize();
    try {
      const response = await this.client.get(`/documents/${documentId}/`, fields ? { params: { fields } } : undefined);
      return response.data;
    } catch (error) {
      console.error(`[ERROR] fetching document ${documentId}:`, errorMessage(error));
      throw error;
    }
  }

  async findByName(path: string, name: string): Promise<NamedResource | null> {
    this.initialize();
    return findByName(this.client, path, name);
  }

  async createNamed(path: string, values: { name: string; [key: string]: unknown }): Promise<NamedResource> {
    this.initialize();
    const entry = await createNamed(this.client, path, values);
    console.log(`[DEBUG] ${path} entry ${entry.id} is ready`);
    return entry;
  }

  async getOrCreateCorrespondent(name: string) {
    const existing = await this.findByName('/correspondents/', name);
    if (existing) return existing;
    if (!mayCreate('correspondents')) {
      console.log('[DEBUG] The suggested correspondent does not exist and new ones are not allowed.');
      return null;
    }
    return this.createNamed('/correspondents/', { name });
  }

  async getOrCreateDocumentType(name: string) {
    const existing = await this.findByName('/document_types/', name);
    if (!existing && !mayCreate('document_types')) {
      console.log('[DEBUG] The suggested document type does not exist and new ones are not allowed.');
      return null;
    }
    // matching_algorithm 1 = "any word"
    return existing || this.createNamed('/document_types/', { name, matching_algorithm: 1, match: '', is_insensitive: true });
  }

  async getTagTextFromId(tagId: number) {
    this.initialize();
    try {
      const response = await this.client.get(`/tags/${tagId}/`);
      return response.data.name;
    } catch (error) {
      console.error(`[ERROR] fetching tag text for ID ${tagId}:`, errorMessage(error));
      return null;
    }
  }

  async getOwnUserID() {
    this.initialize();
    try {
        const response = await this.client.get('/users/', {
            params: {
                current_user: true,
                full_perms: true
            }
        });
        
        if (response.data.results && response.data.results.length > 0) {
            const userInfo = response.data.results;
            // The API token already scopes `current_user` to its owner. A username
            // is only needed to disambiguate older Paperless responses that return
            // more than one entry; setup intentionally allows this field to be blank.
            const configuredUsername = process.env.PAPERLESS_USERNAME?.trim();
            const user = configuredUsername
                ? userInfo.find((user: { username: string }) => user.username === configuredUsername)
                : userInfo[0];
            if (user) {
                console.log(`[DEBUG] Found own user ID: ${user.id}`);
                return user.id;
            }
        }
        return null;
    } catch (error) {
        console.error('[ERROR] fetching own user ID:', errorMessage(error));
        return null;
    }
}
  // Checks if the document is accessable by the current user
  async getPermissionOfDocument(documentId: number | string) {
    this.initialize();
    try {
      const response = await this.client.get(`/documents/${documentId}/`);
      return response.data.user_can_change;
    } catch (error) {
      console.error(`[ERROR] No Permission to edit document ${documentId}:`, errorMessage(error));
      return null;
    }
  }

  async getUsers({ throwOnError = false }: { throwOnError?: boolean } = {}) {
    this.initialize();
    try {
      let users: Record<string, unknown>[] = [];
      let page = 1;
      let hasNextPage = true;

      while (hasNextPage) {
        const response = await this.client.get('/users/', {
          params: {
            fields: 'id,username,first_name,last_name,email',
            page,
            page_size: 100
          }
        });

        users = users.concat(response.data.results || []);
        hasNextPage = response.data.next !== null;
        page += 1;
      }

      return users;
    } catch (error) {
      console.error('[ERROR] fetching users:', errorMessage(error));
      if (throwOnError) throw error;
      return [];
    }
  }


  /** Sends what really changes and returns the document as Paperless has it now. */
  async writeDocument(documentId: number | string, before: DocumentUpdate, updates: DocumentUpdate): Promise<DocumentUpdate> {
    const after: DocumentUpdate = await writeChanges(this.client, `/documents/${documentId}/`, before, updates).catch((error) => {
      // A tag may have been deleted since its id was cached. The next attempt looks again.
      if (errorResponse(error).status === 400) this.clearTagCache();
      throw error;
    });
    if (after !== before) console.log(`[SUCCESS] Updated document ${documentId}`);
    return after;
  }

  /**
   * Set exactly these fields and report what changed. A list, such as the tags,
   * replaces the one the document has.
   *
   * `current` is the document as just read, for callers that already have it.
   */
  async patchDocument(documentId: number | string, partial: DocumentUpdate = {}, { current }: { current?: DocumentUpdate } = {}) {
    this.initialize();
    if (!this.client) return { ok: false, error: 'Paperless is not connected yet.' };
    if (!documentId) return { ok: false, error: 'documentId is required' };
    try {
      const before = current || await this.getDocument(documentId);
      const after = await this.writeDocument(documentId, before, partial);
      return { ok: true, before, after, diff: compareMetadata(before, after) };
    } catch (error) {
      if (error instanceof PublicError) return { ok: false, error: error.message, status: error.status, cause: error };
      return { ok: false, error: `Paperless did not accept the update: ${paperlessErrorMessage(error)}`, status: errorResponse(error).status, cause: error };
    }
  }

  /**
   * Write metadata without removing anything the document already has: tags are
   * added and an existing correspondent stays. Returns the updated document, or
   * null when Paperless did not accept the write (it throws with `throwOnError`).
   */
  async updateDocument(
    documentId: number | string,
    updates: DocumentUpdate,
    // Automatic updates add tags and keep a correspondent that is already set.
    // `replace` is for values a person chose.
    { current, throwOnError = false, replace = false }: { current?: DocumentUpdate; throwOnError?: boolean; replace?: boolean } = {}
  ) {
    this.initialize();
    if (!this.client) {
      if (throwOnError) throw new PublicError('Paperless is not connected yet.');
      return null;
    }
    try {
      const before = current || await this.getDocument(documentId);
      return await this.writeDocument(documentId, before, this.prepareUpdate(documentId, before, updates, replace));
    } catch (error) {
      console.error(`[ERROR] updating document ${documentId}:`, paperlessErrorMessage(error));
      if (!throwOnError) return null;
      if (error instanceof PublicError) throw error;
      throw new Error(`Paperless did not accept the update: ${paperlessErrorMessage(error)}`, { cause: error });
    }
  }

  /** The update in the form Paperless takes, merged with what the document has. */
  prepareUpdate(documentId: number | string, before: DocumentUpdate, updates: DocumentUpdate, replace = false): DocumentUpdate {
    const patch: DocumentUpdate = { ...updates };
    if (patch.tags && !replace) patch.tags = [...new Set([...(before.tags || []), ...patch.tags])];
    if (!replace && before.correspondent) delete patch.correspondent;
    if (!replace && before.owner) delete patch.owner;
    if (patch.created !== undefined) {
      const created = this.normalizeDocumentDate(patch.created);
      if (created) patch.created = created;
      else {
        console.warn(`[WARN] The suggested date for document ${documentId} is not a date. Keeping the current one.`);
        delete patch.created;
      }
    }
    if (patch.title && patch.title.length > 128) {
      patch.title = `${patch.title.substring(0, 124)}…`;
      console.warn(`[WARN] Title truncated to 128 characters for document ${documentId}`);
    }
    return patch;
  }
}
const paperlessService = new PaperlessService();

export default paperlessService;
module.exports = paperlessService;
