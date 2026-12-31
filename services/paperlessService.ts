// services/paperlessService.js
import axios from 'axios';
import { createPaperlessClient, paperlessErrorMessage } from './paperlessHttp';
 
const config = require('../config/config');
 
const triggerTagPolicy = require('./triggerTagPolicy');
 
const { compareMetadata } = require('./metadataDiff');

type AxiosClient = ReturnType<typeof axios.create>;
interface NamedResource { id: number; name: string; [key: string]: unknown }
interface ScannableDocument { id: number; title: string; created?: string; tags?: number[]; owner?: number | null }
interface ProcessingOptions { restrictToExistingTags?: boolean; restrictToExistingCorrespondents?: boolean }
interface DocumentUpdate { [key: string]: unknown; tags?: number[]; title?: string; created?: string; correspondent?: unknown }
const MAX_THUMBNAIL_BYTES = 10 * 1024 * 1024;
const PAPERLESS_REQUEST_TIMEOUT_MS = 15_000;
// Names are small, so one page can hold many. Documents stay at 100 because
// Paperless checks permissions for each one, which is slow on small servers.
const NAMES_PAGE_SIZE = 250;
const DOCUMENTS_PAGE_SIZE = 100;
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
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
  tagCache: Map<string, NamedResource>;
  customFieldCache: Map<string, NamedResource>;
  lastTagRefresh: number;
  lastCustomFieldRefresh: number;
  CACHE_LIFETIME: number;

  constructor() {
    this.client = null as unknown as AxiosClient;
    this.tagCache = new Map();
    this.customFieldCache = new Map();
    this.lastTagRefresh = 0;
    this.lastCustomFieldRefresh = 0;
    this.CACHE_LIFETIME = (config.tagCacheTtlSeconds || 300) * 1000;
  }

  reset() {
    this.client = null as unknown as AxiosClient;
    this.tagCache.clear();
    this.customFieldCache.clear();
    this.lastTagRefresh = 0;
    this.lastCustomFieldRefresh = 0;
  }

  initialize() {
    if (!this.client && config.paperless.apiUrl && config.paperless.apiToken) {
      this.client = createPaperlessClient(config.paperless.apiUrl, config.paperless.apiToken, PAPERLESS_REQUEST_TIMEOUT_MS);
    }
  }

  /** The date as Paperless expects it, or null when the text is not a date. */
  normalizeDocumentDate(value: unknown): string | null {
    const text = String(value || '').trim();
    const iso = /^(\d{4})(?:-(\d{2})(?:-(\d{2})(?:[T ].*)?)?)?$/.exec(text);
    const dayFirst = /^(\d{1,2})[.-](\d{1,2})[.-](\d{4})$/.exec(text);
    const [year, month = '01', day = '01'] = iso ? iso.slice(1) : dayFirst ? dayFirst.slice(1).reverse() : [];
    if (!year) return null;
    const date = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
    // An impossible day such as 31 February moves to another date.
    const parsed = new Date(`${date}T00:00:00Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(date) ? date : null;
  }

  /**
   * Every entry of a Paperless list. Throws when a page cannot be read, so a
   * partial list is never mistaken for a complete one.
   */
  async listAll(path: string, params: Record<string, string | number> = {}): Promise<NamedResource[]> {
    this.initialize();
    if (!this.client) throw new Error('Paperless client not initialized');
    const entries: NamedResource[] = [];
    for (let page = 1; ; page += 1) {
      const { data } = await this.client.get(path, { params: { page_size: NAMES_PAGE_SIZE, ...params, page } });
      if (!Array.isArray(data?.results)) throw new Error(`Paperless returned an unexpected answer for ${path}`);
      for (const entry of data.results) entries.push(entry);
      if (!data.next) return entries;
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
    this.client = createPaperlessClient(apiUrl, apiToken, PAPERLESS_REQUEST_TIMEOUT_MS);

    // Test the connection against a versioned, authenticated endpoint. The API
    // root redirects to the HTML schema view, which rejects a strict versioned
    // Accept header with 406 and would report a healthy instance as broken.
    try {
      await this.client.get('/ui_settings/');
      return true;
    } catch (error) {
      console.error('[ERROR] Failed to initialize with credentials:', errorMessage(error));
      this.client = null as unknown as AxiosClient;
      return false;
    }
  }

  async createCustomFieldSafely(fieldName: string, fieldType: string, default_currency?: string) {
    try {
      // Try to create the field first
      const response = await this.client.post('/custom_fields/', { 
        name: fieldName,
        data_type: fieldType,
        extra_data: {
          default_currency: default_currency || null
        }
      });
      const newField = response.data;
      console.log(`[DEBUG] Successfully created custom field "${fieldName}" with ID ${newField.id}`);
      this.customFieldCache.set(fieldName.toLowerCase(), newField);
      return newField;
    } catch (error) { 
      if (errorResponse(error)?.status === 400) {
        await this.refreshCustomFieldCache();
        const existingField = await this.findExistingCustomField(fieldName);
        if (existingField) {
          return existingField;
        }
      }
      throw error; // When couldn't find the field, rethrow the error
    }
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
    
    const cachedField = this.customFieldCache.get(normalizedName);
    if (cachedField) {
      console.log(`[DEBUG] Found custom field "${fieldName}" in cache with ID ${cachedField.id}`);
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
        console.log(`[DEBUG] Found existing custom field "${fieldName}" via API with ID ${foundField.id}`);
        this.customFieldCache.set(normalizedName, foundField);
        return foundField;
      }
    } catch (error) {
      console.warn(`[ERROR] searching for custom field "${fieldName}":`, errorMessage(error));
    }

    return null;
  }

  async refreshCustomFieldCache() {
    const fields = await this.listAll('/custom_fields/');
    this.customFieldCache = new Map(fields.map((field) => [field.name.toLowerCase(), field]));
    this.lastCustomFieldRefresh = Date.now();
    console.log(`[DEBUG] Custom field cache refreshed. Found ${this.customFieldCache.size} fields.`);
  }

  /** The tag with this name, or null when Paperless has none. Throws when Paperless cannot be asked. */
  async findExistingTag(tagName: string): Promise<NamedResource | null> {
    const normalizedName = tagName.trim().toLowerCase();
    const cachedTag = this.tagCache.get(normalizedName);
    if (cachedTag) return cachedTag;

    this.initialize();
    const response = await this.client.get('/tags/', { params: { name__iexact: normalizedName } });
    const foundTag = response.data.results[0];
    if (!foundTag) return null;
    this.tagCache.set(normalizedName, foundTag);
    return foundTag;
  }

  async createTagSafely(tagName: string) {
    const normalizedName = tagName.toLowerCase();
    
    try {
      // Versuche zuerst, den Tag zu erstellen
      const response = await this.client.post('/tags/', { name: tagName });
      const newTag = response.data;
      console.log(`[DEBUG] Successfully created tag "${tagName}" with ID ${newTag.id}`);
      this.tagCache.set(normalizedName, newTag);
      return newTag;
    } catch (error) {
      if (errorResponse(error)?.status === 400) {
        // Bei einem 400er Fehler könnte der Tag bereits existieren
        // Aktualisiere den Cache und suche erneut
        await this.refreshTagCache();
        
        // Suche nochmal nach dem Tag
        const existingTag = await this.findExistingTag(tagName);
        if (existingTag) {
          return existingTag;
        }
      }
      throw error; // Wenn wir den Tag nicht finden konnten, werfen wir den Fehler weiter
    }
  }

  async deleteUnusedTag(tagId: number) {
    this.initialize();
    const response = await this.client.get(`/tags/${tagId}/`);
    const tag = response.data;
    if (Number(tag.document_count || 0) !== 0) throw new Error('Tag is assigned to documents');
    await this.client.delete(`/tags/${tagId}/`);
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

  async getDocumentsByTag(tagId: number) {
    this.initialize();
    if (!this.client) throw new Error('Paperless client not initialized');
    const documents: Array<{ id: number; tags: number[]; title?: string }> = [];
    let page = 1;
    let hasMore = true;
    while (hasMore) {
      const response = await this.client.get('/documents/', {
        params: {
          page,
          page_size: 100,
          fields: 'id,title,tags',
          tags__id__all: String(tagId)
        }
      });
      const results = Array.isArray(response?.data?.results) ? response.data.results : [];
      for (const document of results) {
        documents.push({
          id: Number(document.id),
          title: document.title ? String(document.title) : undefined,
          tags: Array.isArray(document.tags) ? document.tags.map(Number) : []
        });
      }
      hasMore = Boolean(response?.data?.next);
      page += 1;
    }
    return documents;
  }

  async processTags(tagNames: string[], options: ProcessingOptions = {}) {
    try {
      this.initialize();
      await this.ensureTagCache();
      
      // Check if we should restrict to existing tags
      // Explicitly check options first, then env var
      const restrictToExistingTags = options.restrictToExistingTags === true || 
                                   (options.restrictToExistingTags === undefined && 
                                    process.env.RESTRICT_TO_EXISTING_TAGS === 'yes');
      
      // Input validation
      if (!tagNames) {
        console.warn('[DEBUG] No tags provided to processTags');
        return { tagIds: [], errors: [] };
      }

      // Convert to array if string is passed
      const tagsArray = typeof tagNames === 'string' 
        ? [tagNames]
        : Array.isArray(tagNames) 
          ? tagNames 
          : [];

      if (tagsArray.length === 0) {
        console.warn('[DEBUG] No valid tags to process');
        return { tagIds: [], errors: [] };
      }
  
      const tagIds = [];
      const errors = [];
      const processedTags = new Set(); // Prevent duplicates
      
      console.log(`[DEBUG] Processing tags with restrictToExistingTags=${restrictToExistingTags}`);
  
      // Process regular tags
      for (const tagName of tagsArray) {
        if (!tagName || typeof tagName !== 'string') {
          console.warn(`[DEBUG] Skipping invalid tag name: ${tagName}`);
          errors.push({ tagName, error: 'Invalid tag name' });
          continue;
        }
  
        const normalizedName = tagName.toLowerCase().trim();
        
        // Skip empty or already processed tags
        if (!normalizedName || processedTags.has(normalizedName)) {
          continue;
        }
  
        try {
          // Search for existing tag first
          let tag = await this.findExistingTag(tagName);
          
          // If no existing tag found and restrictions are not enabled, create new one
          if (!tag && !restrictToExistingTags) {
            tag = await this.createTagSafely(tagName);
          } else if (!tag && restrictToExistingTags) {
            console.log(`[DEBUG] Tag "${tagName}" does not exist and restrictions are enabled, skipping`);
            errors.push({ tagName, error: 'Tag does not exist and restrictions are enabled' });
            continue;
          }
  
          if (tag && tag.id) {
            tagIds.push(tag.id);
            processedTags.add(normalizedName);
          }
  
        } catch (error) {
          console.error(`[ERROR] processing tag "${tagName}":`, errorMessage(error));
          errors.push({ tagName, error: errorMessage(error) });
        }
      }
  
      // Add AI-Processed tag if enabled
      if (process.env.ADD_AI_PROCESSED_TAG === 'yes' && process.env.AI_PROCESSED_TAG_NAME) {
        try {
          const aiTagName = process.env.AI_PROCESSED_TAG_NAME;
          let aiTag = await this.findExistingTag(aiTagName);
          
          if (!aiTag) {
            aiTag = await this.createTagSafely(aiTagName);
          }
  
          if (aiTag && aiTag.id) {
            tagIds.push(aiTag.id);
          }
        } catch (error) {
          console.error(`[ERROR] processing AI tag "${process.env.AI_PROCESSED_TAG_NAME}":`, errorMessage(error));
          errors.push({ tagName: process.env.AI_PROCESSED_TAG_NAME, error: errorMessage(error) });
        }
      }
  
      return { 
        tagIds: [...new Set(tagIds)], // Remove any duplicates
        errors 
      };      
    } catch (error) {
      console.error('[ERROR] in processTags:', error);
      throw new Error(`[ERROR] Failed to process tags: ${errorMessage(error)}`, { cause: error });
    }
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

  /**
   * Every document a scan may work on. Throws when a page or a configured tag
   * cannot be read: without the ignore tags a scan would touch documents the
   * user excluded.
   */
  async getAllDocuments(): Promise<ScannableDocument[]> {
    this.initialize();
    if (!this.client) throw new Error('Paperless client not initialized');
    const tagIdsFor = async (names: string[]) => {
      if (names.length) await this.ensureTagCache();
      const ids: number[] = [];
      for (const name of names) {
        const tag = await this.findExistingTag(name);
        if (tag) ids.push(Number(tag.id));
      }
      return ids;
    };

    const ignored = new Set(await tagIdsFor(String(config.ignoreTags || '').split(',').map((tag) => tag.trim()).filter(Boolean)));
    const triggerPolicy = triggerTagPolicy.getPolicy(process.env);
    if (triggerPolicy.fellBackToAllDocuments) {
      console.warn('[WARN] Trigger-tag filtering was enabled without tags. Scanning all eligible documents instead.');
    }
    const params: Record<string, string | number> = {
      page_size: DOCUMENTS_PAGE_SIZE,
      fields: 'id,title,created,added,tags,correspondent,owner'
    };
    if (triggerPolicy.filterActive) {
      const triggerIds = await tagIdsFor(triggerPolicy.tags);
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

  async getAllDocumentIdsUnfiltered() {
    const documents = await this.listAll('/documents/', { page_size: DOCUMENTS_PAGE_SIZE, fields: 'id' });
    return documents.map((document) => Number(document.id)).filter(Number.isInteger);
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

  async getDocument(documentId: number | string) {
    this.initialize();
    try {
      const response = await this.client.get(`/documents/${documentId}/`);
      return response.data;
    } catch (error) {
      console.error(`[ERROR] fetching document ${documentId}:`, errorMessage(error));
      throw error;
    }
  }

  /** Exact name lookup, ignoring case. A partial search would only see its first page. */
  async findByName(path: string, name: string): Promise<{ id: number; name: string } | null> {
    this.initialize();
    const response = await this.client.get(path, { params: { name__iexact: name } });
    const match = response.data.results[0];
    return match ? { id: match.id, name: match.name } : null;
  }

  /** Create an entry, or return the one another process created in the meantime. */
  async createNamed(path: string, values: { name: string; [key: string]: unknown }): Promise<{ id: number; name: string }> {
    try {
      const response = await this.client.post(path, values);
      console.log(`[DEBUG] Created ${path} entry with ID ${response.data.id}`);
      return response.data;
    } catch (error) {
      const existing = errorResponse(error).status === 400 ? await this.findByName(path, values.name) : null;
      if (existing) return existing;
      throw error;
    }
  }

  async getOrCreateCorrespondent(name: string, options: ProcessingOptions = {}) {
    const restricted = options.restrictToExistingCorrespondents
      ?? process.env.RESTRICT_TO_EXISTING_CORRESPONDENTS === 'yes';
    const existing = await this.findByName('/correspondents/', name);
    if (existing) return existing;
    if (restricted) {
      console.log('[DEBUG] The suggested correspondent does not exist and new ones are not allowed.');
      return null;
    }
    return this.createNamed('/correspondents/', { name });
  }

  async getOrCreateDocumentType(name: string) {
    const existing = await this.findByName('/document_types/', name);
    if (!existing && process.env.RESTRICT_TO_EXISTING_DOCUMENT_TYPES === 'yes') {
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


  /**
   * Apply a partial metadata patch to a single document and return a
   * structured diff describing what actually changed on the Paperless side.
   *
   * The diff is computed from the live document state before and after the
   * PATCH call, so fields Paperless rejected (validation errors, immutable
   * fields) are not reported as changed. The result keeps the original
   * raw responses available so callers can persist additional context.
   *
   * @param {number|string} documentId
   * @param {object} partial - Subset of { title, tags, correspondent,
   *   document_type, language, custom_fields, created, owner }.
   * @returns {Promise<{ ok: boolean, before?: object, after?: object,
   *   diff?: Array<{field:string,before:*,after:*,applied:boolean,error?:string}>,
   *   error?: string, status?: number }>}
   */
  async patchDocument(documentId: number | string, partial: DocumentUpdate = {}) {
    this.initialize();
    if (!this.client) {
      return { ok: false, error: 'Paperless client not initialized' };
    }
    if (!documentId) {
      return { ok: false, error: 'documentId is required' };
    }

    let before;
    try {
      before = await this.getDocument(documentId);
    } catch (error) {
      return {
        ok: false,
        error: `Failed to load document ${documentId}: ${errorMessage(error)}`,
        status: errorResponse(error)?.status
      };
    }

    try {
      await this.client.patch(`/documents/${documentId}/`, partial);
    } catch (error) {
      return {
        ok: false,
        error: `PATCH failed: ${paperlessErrorMessage(error)}`,
        status: errorResponse(error)?.status
      };
    }

    let after;
    try {
      after = await this.getDocument(documentId);
    } catch (error) {
      return {
        ok: false,
        error: `Failed to reload document ${documentId}: ${errorMessage(error)}`,
        status: errorResponse(error)?.status
      };
    }

    const diff = compareMetadata(before || {}, after || {});
    return { ok: true, before, after, diff };
  }

  /**
   * Write metadata without removing anything the document already has: tags are
   * added and an existing correspondent stays. Returns the updated document, or
   * null when Paperless did not accept the write (it throws with `throwOnError`).
   *
   * `current` is the document as just read, for callers that already have it.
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
      if (throwOnError) throw new Error('Paperless client not initialized');
      return null;
    }
    try {
      const before = current || await this.getDocument(documentId);
      const patch: DocumentUpdate = { ...updates };
      if (patch.tags && !replace) patch.tags = [...new Set([...(before.tags || []), ...patch.tags])];
      if (!replace && before.correspondent && patch.correspondent) delete patch.correspondent;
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
      const response = await this.client.patch(`/documents/${documentId}/`, patch);
      console.log(`[SUCCESS] Updated document ${documentId}: ${Object.keys(patch).join(', ')}`);
      return response.data?.id ? response.data : await this.getDocument(documentId);
    } catch (error) {
      console.error(`[ERROR] updating document ${documentId}:`, paperlessErrorMessage(error));
      if (throwOnError) throw new Error(`Paperless did not accept the update: ${paperlessErrorMessage(error)}`, { cause: error });
      return null;
    }
  }
}
const paperlessService = new PaperlessService();

export default paperlessService;
module.exports = paperlessService;
