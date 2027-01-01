'use strict';

// An in-memory Paperless-ngx for tests and scripts/benchmark-runtime.mjs. It
// implements the parts of REST API version 9 that Tagvico uses and is strict
// where Paperless is strict: it rejects custom-field values in the wrong form,
// duplicate names and unknown filters, and a PATCH replaces whole lists.

const http = require('node:http');

const COLLECTIONS = ['documents', 'tags', 'correspondents', 'document_types', 'custom_fields', 'users'];
const LIST_PARAMETERS = new Set([
  'page', 'page_size', 'ordering', 'fields', 'full_perms', 'current_user', 'count', 'query', 'truncate_content',
  'name__iexact', 'name__icontains', 'id', 'id__in', 'tags__id__in', 'tags__id__all', 'tags__id__none',
  'correspondent__id', 'document_type__id', 'created__date__gte', 'created__date__lte', 'added__gt', 'is_tagged'
]);

const isoDate = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value));

/** Paperless' own rules for the wire form of a custom-field value. */
function customFieldError(field, value) {
  if (value === null || value === undefined) return null;
  switch (field.data_type) {
    case 'integer': return Number.isInteger(Number(value)) && String(value).trim() !== '' ? null : 'A valid integer is required.';
    case 'float': return Number.isFinite(Number(value)) && String(value).trim() !== '' ? null : 'A valid number is required.';
    case 'boolean': return typeof value === 'boolean' ? null : 'Must be a valid boolean.';
    case 'date': return isoDate(value) ? null : 'Date has wrong format. Use YYYY-MM-DD.';
    case 'url': return /^[a-z][a-z0-9+.-]*:.+/i.test(String(value)) ? null : 'Enter a valid URL.';
    case 'monetary': return /^([A-Z]{3})?-?\d+(\.\d{1,2})?$/.test(String(value)) ? null : 'Must be a two-decimal number with optional currency code e.g. GBP123.45';
    case 'select': return field.extra_data.select_options.some((option) => option.id === value) ? null : `Value must be an id of an element in ${JSON.stringify(field.extra_data.select_options)}`;
    case 'documentlink': return Array.isArray(value) && value.every(Number.isInteger) ? null : 'Value must be a list';
    case 'string': return String(value).length <= 128 ? null : 'Ensure this value has at most 128 characters';
    default: return null;
  }
}

/**
 * @param {object} [options]
 * @param {number} [options.latencyMs] Delay before every answer.
 * @param {string} [options.token] The only accepted API token.
 * @param {(method: string, url: URL) => unknown} [options.before] Runs before every answer.
 */
async function startFakePaperless(options = {}) {
  const token = options.token || 'fake-paperless-token';
  const store = Object.fromEntries(COLLECTIONS.map((name) => [name, new Map()]));
  const requests = [];
  const faults = [];
  const nextId = (name) => Math.max(0, ...store[name].keys()) + 1;
  const add = (name, record) => {
    const id = record.id ?? nextId(name);
    const saved = { ...record, id };
    store[name].set(id, saved);
    return saved;
  };

  add('users', { id: 1, username: 'tagvico' });
  const addDocument = (record = {}) => add('documents', {
    title: 'Untitled',
    content: '',
    tags: [],
    correspondent: null,
    document_type: null,
    custom_fields: [],
    created: '2026-01-15',
    added: '2026-01-15T10:00:00Z',
    modified: '2026-01-15T10:00:00Z',
    owner: 1,
    user_can_change: true,
    notes: [],
    ...record
  });

  const project = (record, url) => {
    const fields = url.searchParams.get('fields');
    if (!fields) return record;
    const wanted = new Set(fields.split(','));
    return Object.fromEntries(Object.entries(record).filter(([key]) => wanted.has(key)));
  };

  const list = (name, url) => {
    // With `hidden` the account may not see the entry, but its id is still in the documents.
    let results = [...store[name].values()].filter((item) => !item.hidden);
    const number = (key) => (url.searchParams.get(key) || '').split(',').filter(Boolean).map(Number);
    const iexact = url.searchParams.get('name__iexact')?.toLowerCase();
    const icontains = url.searchParams.get('name__icontains')?.toLowerCase();
    if (iexact !== undefined) results = results.filter((item) => item.name.toLowerCase() === iexact);
    if (icontains !== undefined) results = results.filter((item) => item.name.toLowerCase().includes(icontains));
    if (url.searchParams.has('id')) results = results.filter((item) => item.id === Number(url.searchParams.get('id')));
    if (url.searchParams.has('id__in')) results = results.filter((item) => number('id__in').includes(item.id));
    if (url.searchParams.has('tags__id__in')) results = results.filter((item) => item.tags.some((id) => number('tags__id__in').includes(id)));
    if (url.searchParams.has('tags__id__all')) results = results.filter((item) => number('tags__id__all').every((id) => item.tags.includes(id)));
    if (url.searchParams.has('tags__id__none')) results = results.filter((item) => !item.tags.some((id) => number('tags__id__none').includes(id)));
    const query = url.searchParams.get('query')?.toLowerCase();
    if (query) results = results.filter((item) => `${item.title} ${item.content}`.toLowerCase().includes(query));
    if (name === 'documents') results.reverse();
    else results.sort((a, b) => String(a.name || a.username).localeCompare(String(b.name || b.username)));
    const size = Math.min(Number(url.searchParams.get('page_size')) || 25, 100_000);
    const page = Number(url.searchParams.get('page')) || 1;
    const slice = results.slice((page - 1) * size, page * size);
    if (page > 1 && !slice.length) return { status: 404, body: { detail: 'Invalid page.' } };
    const next = new URL(url);
    next.searchParams.set('page', String(page + 1));
    return {
      status: 200,
      body: {
        count: results.length,
        next: page * size < results.length ? next.href : null,
        previous: null,
        all: results.map((item) => item.id),
        results: slice.map((item) => project(item, url))
      }
    };
  };

  let edits = 0;
  const patchDocument = (current, body) => {
    const problems = {};
    if (body.title !== undefined && (body.title === null || String(body.title).length > 128)) {
      problems.title = [body.title === null ? 'This field may not be null.' : 'Ensure this field has no more than 128 characters.'];
    }
    if (body.created !== undefined && !isoDate(String(body.created).slice(0, 10))) problems.created = ['Date has wrong format.'];
    for (const [key, collection] of [['correspondent', 'correspondents'], ['document_type', 'document_types'], ['owner', 'users']]) {
      if (body[key] !== undefined && body[key] !== null && !store[collection].has(body[key])) {
        problems[key] = [`Invalid pk "${JSON.stringify(body[key])}" - object does not exist.`];
      }
    }
    if (body.tags !== undefined && (!Array.isArray(body.tags) || body.tags.some((id) => !store.tags.has(id)))) {
      problems.tags = ['Invalid pk - object does not exist.'];
    }
    if (body.custom_fields !== undefined) {
      const invalid = (body.custom_fields || []).map((entry) => {
        const field = store.custom_fields.get(entry.field);
        return field ? customFieldError(field, entry.value) : 'Invalid pk - object does not exist.';
      });
      if (invalid.some(Boolean)) problems.custom_fields = invalid.map((message) => message ? { non_field_errors: [message] } : {});
    }
    if (Object.keys(problems).length) return { status: 400, body: problems };
    const known = Object.fromEntries(Object.entries(body).filter(([key]) => key in current && key !== 'id'));
    const saved = { ...current, ...known, modified: `2026-01-15T10:00:00.${String(edits += 1).padStart(6, '0')}Z` };
    store.documents.set(current.id, saved);
    return { status: 200, body: saved };
  };

  const answer = (method, url, body, headers) => {
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts[0] !== 'api') return { status: 404, body: { detail: 'Not found.' } };
    if (headers.authorization !== `Token ${token}`) return { status: 401, body: { detail: 'Invalid token.' } };
    const [, name, id, action] = parts;
    if (name === 'ui_settings') {
      return { status: 200, body: { user: { id: 1, username: 'tagvico', is_superuser: true }, settings: {}, permissions: [] } };
    }
    if (name === 'statistics') return { status: 200, body: { documents_total: store.documents.size } };
    if (!COLLECTIONS.includes(name)) return { status: 404, body: { detail: 'Not found.' } };
    if (!id) {
      if (method === 'GET') {
        const unknown = [...url.searchParams.keys()].filter((key) => !LIST_PARAMETERS.has(key));
        if (unknown.length && options.strictFilters) throw new Error(`Unknown Paperless filter: ${unknown.join(', ')}`);
        return list(name, url);
      }
      if (method === 'POST' && name !== 'documents') {
        if ([...store[name].values()].some((item) => item.name?.toLowerCase() === String(body.name || '').toLowerCase())) {
          return { status: 400, body: { error: 'Object violates owner / name unique constraint' } };
        }
        return { status: 201, body: add(name, body) };
      }
      return { status: 405, body: { detail: 'Method not allowed.' } };
    }
    const record = store[name].get(Number(id));
    if (!record) return { status: 404, body: { detail: 'No Document matches the given query.' } };
    if (name === 'documents' && action === 'notes' && method === 'POST') record.notes.push({ note: body.note });
    if (name === 'documents' && action === 'notes') return { status: 200, body: record.notes };
    if (action) return { status: 404, body: { detail: 'Not found.' } };
    if (method === 'GET') return { status: 200, body: project(record, url) };
    if (method === 'DELETE') { store[name].delete(record.id); return { status: 204, body: null }; }
    if (method === 'PATCH') {
      if (name === 'documents') return patchDocument(record, body);
      const saved = { ...record, ...body, id: record.id };
      store[name].set(record.id, saved);
      return { status: 200, body: saved };
    }
    return { status: 405, body: { detail: 'Method not allowed.' } };
  };

  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString('utf8');
    const url = new URL(request.url, `http://${request.headers.host}`);
    let body = {};
    try { body = text ? JSON.parse(text) : {}; } catch { /* multipart uploads are not modelled */ }
    requests.push({ method: request.method, path: url.pathname, search: url.search, body, authorization: request.headers.authorization });
    await options.before?.(request.method, url);
    if (options.latencyMs) await new Promise((resolve) => setTimeout(resolve, options.latencyMs));
    const fault = faults.find((entry) => entry.times > 0 && entry.match(request.method, url));
    let result;
    if (fault) {
      fault.times -= 1;
      if (fault.applied) answer(request.method, url, body, request.headers);
      if (fault.status === 0) { request.socket.destroy(); return; }
      result = { status: fault.status, body: { detail: 'Injected failure.' }, headers: fault.headers };
    } else {
      result = answer(request.method, url, body, request.headers);
    }
    response.writeHead(result.status, { 'content-type': 'application/json', 'x-api-version': '9', 'x-version': '2.20.15', ...result.headers });
    response.end(result.body === null ? undefined : JSON.stringify(result.body));
  });
  await new Promise((resolve) => server.listen(options.port || 0, '127.0.0.1', resolve));

  return {
    url: `http://127.0.0.1:${server.address().port}`,
    apiUrl: `http://127.0.0.1:${server.address().port}/api`,
    token,
    store,
    requests,
    add,
    addDocument,
    document: (id) => store.documents.get(id),
    /**
     * Lets the next `times` matching requests fail; status 0 drops the
     * connection. With `applied` the change happens and only its answer is lost.
     */
    fail: (match, status, times = 1, headers = {}, { applied = false } = {}) => {
      const matches = typeof match === 'function' ? match : (method, url) => `${method} ${url.pathname}`.includes(match);
      faults.push({ match: matches, status, times, headers, applied });
    },
    /** The changes that arrived: method and path. */
    changes: () => requests.filter(({ method }) => method !== 'GET').map(({ method, path }) => `${method} ${path}`),
    clearFaults: () => { faults.length = 0; },
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); })
  };
}

module.exports = { startFakePaperless, customFieldError };
