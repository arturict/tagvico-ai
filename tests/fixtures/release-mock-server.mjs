import http from 'node:http';

const port = Number(process.env.PORT || 4010);
let releaseDocumentId = Number(process.env.RELEASE_DOCUMENT_ID || 42);
let releaseActionDocumentId = Number(process.env.RELEASE_ACTION_DOCUMENT_ID || 43);
const documents = new Map([
  [42, {
    id: 42,
    title: 'Synthetic insurance renewal',
    content: 'Synthetic renewal notice. Reply by 2026-08-15.',
    tags: [],
    correspondent: null,
    document_type: null,
    custom_fields: [],
    created: '2026-07-21',
    language: 'en',
    owner: 1
  }],
  [43, {
    id: 43,
    title: 'Synthetic follow-up letter',
    content: 'Synthetic follow-up letter for the release approval path.',
    tags: [],
    correspondent: null,
    document_type: null,
    custom_fields: [],
    created: '2026-07-22',
    language: 'en',
    owner: 1
  }]
]);
const tags = [];
const customFields = [];
let groundedDocumentReads = 0;
let filingRequests = 0;
let refuseFiling = false;

const readBody = async (request) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
};

const json = (response, status, body) => {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
};

const collection = (results) => ({ count: results.length, next: null, previous: null, results });

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);
  const path = url.pathname;

  if (path === '/health') return json(response, 200, { ok: true });
  if (path === '/__release/state') {
    return json(response, 200, {
      documents: [...documents.values()],
      tags,
      customFields,
      groundedDocumentReads,
      filingRequests,
      releaseDocumentId,
      releaseActionDocumentId
    });
  }
  if (path === '/__release/config' && request.method === 'POST') {
    const body = await readBody(request);
    const documentId = Number(body.releaseDocumentId);
    const actionDocumentId = Number(body.releaseActionDocumentId);
    if (!Number.isInteger(documentId) || documentId <= 0
      || !Number.isInteger(actionDocumentId) || actionDocumentId <= 0) {
      return json(response, 400, { error: 'Valid release document IDs are required' });
    }
    releaseDocumentId = documentId;
    releaseActionDocumentId = actionDocumentId;
    return json(response, 200, { releaseDocumentId, releaseActionDocumentId });
  }
  if (path === '/__release/filing' && request.method === 'POST') {
    refuseFiling = Boolean((await readBody(request)).refuse);
    return json(response, 200, { refuseFiling });
  }
  if ((path === '/' || path === '/api/' || path === '/api') && request.headers.authorization === 'Token release-paperless-token') {
    return json(response, 200, { paperless_version: 'release-fixture' });
  }
  if (path === '/v1/models' && request.method === 'GET') {
    return json(response, 200, {
      object: 'list',
      data: [
        { id: 'release-mock', object: 'model', owned_by: 'tagvico' },
        { id: 'text-embedding-release', object: 'model', owned_by: 'tagvico' }
      ]
    });
  }
  if (['/v1/chat/completions', '/catalogless/chat/completions'].includes(path) && request.method === 'POST') {
    const body = await readBody(request);
    const forcedToolName = body.tool_choice?.function?.name;
    if (!body.stream && forcedToolName) {
      return json(response, 200, {
        id: 'chatcmpl-release-setup-tool',
        object: 'chat.completion',
        created: 0,
        model: body.model || 'release-mock',
        choices: [{
          index: 0,
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{
              id: 'call_release_setup_check',
              type: 'function',
              function: { name: forcedToolName, arguments: JSON.stringify({ supported: true }) }
            }]
          },
          finish_reason: 'tool_calls'
        }],
        usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 }
      });
    }
    if (!body.stream && JSON.stringify(body.messages || []).includes('Confidence scoring:')) {
      if (refuseFiling) return json(response, 401, { error: { message: 'Incorrect API key provided.', type: 'invalid_request_error' } });
      filingRequests += 1;
      return json(response, 200, {
        id: 'chatcmpl-release-filing',
        object: 'chat.completion',
        created: 0,
        model: body.model || 'release-mock',
        choices: [{
          index: 0,
          message: {
            role: 'assistant',
            content: JSON.stringify({
              title: 'Filed by the release fixture',
              tags: ['Release invoice'],
              correspondent: 'Synthetic Energy Ltd',
              document_type: 'Synthetic invoice',
              document_date: '2026-03-04',
              language: 'en',
              custom_fields: { 0: { field_name: 'Release amount', value: 'EUR 1.234,50' } },
              confidence: { title: 0.9, tags: 0.9, correspondent: 0.9, document_type: 0.9, custom_fields: 0.9, owner: 0.1 }
            })
          },
          finish_reason: 'stop'
        }],
        usage: { prompt_tokens: 900, completion_tokens: 90, total_tokens: 990 }
      });
    }
    const requestsProposal = JSON.stringify(body.messages || []).includes('Prepare a follow-up action');
    const requestsDocumentRead = JSON.stringify(body.messages || []).includes('When is the insurance renewal due');
    const hasToolResult = Array.isArray(body.messages) && body.messages.some((message) => message.role === 'tool');
    if (body.stream && requestsProposal && !hasToolResult) {
      const argumentsJson = JSON.stringify({
        paperlessDocumentId: releaseActionDocumentId,
        title: 'Review synthetic renewal terms',
        summary: 'Prepared by the synthetic v3 release fixture.',
        priority: 'high',
        dueAt: '2026-08-15',
        steps: [{ title: 'Compare renewal terms', dueAt: '2026-08-10' }]
      });
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      response.write(`data: ${JSON.stringify({ id: 'chatcmpl-release-tool', object: 'chat.completion.chunk', created: 0, model: body.model || 'release-mock', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_release_proposal', type: 'function', function: { name: 'propose_action', arguments: argumentsJson } }] }, finish_reason: null }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ id: 'chatcmpl-release-tool', object: 'chat.completion.chunk', created: 0, model: body.model || 'release-mock', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
      response.end('data: [DONE]\n\n');
      return;
    }
    if (body.stream && requestsDocumentRead && !hasToolResult) {
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      response.write(`data: ${JSON.stringify({ id: 'chatcmpl-release-read', object: 'chat.completion.chunk', created: 0, model: body.model || 'release-mock', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_release_document', type: 'function', function: { name: 'get_document', arguments: JSON.stringify({ documentId: releaseDocumentId }) } }] }, finish_reason: null }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ id: 'chatcmpl-release-read', object: 'chat.completion.chunk', created: 0, model: body.model || 'release-mock', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
      response.end('data: [DONE]\n\n');
      return;
    }
    const content = requestsProposal
      ? 'The requested synthetic proposal is ready for approval.'
      : requestsDocumentRead
        ? `The verified synthetic source is available in Paperless [doc:${releaseDocumentId}].`
        : 'Synthetic release response.';
    if (body.stream) {
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      response.write(`data: ${JSON.stringify({ id: 'chatcmpl-release', object: 'chat.completion.chunk', created: 0, model: body.model || 'release-mock', choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ id: 'chatcmpl-release', object: 'chat.completion.chunk', created: 0, model: body.model || 'release-mock', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
      response.end('data: [DONE]\n\n');
      return;
    }
    return json(response, 200, {
      id: 'chatcmpl-release',
      object: 'chat.completion',
      created: 0,
      model: body.model || 'release-mock',
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 12, completion_tokens: 12, total_tokens: 24 }
    });
  }

  if (!path.startsWith('/api/')) return json(response, 404, { detail: 'Not found' });
  if (request.headers.authorization !== 'Token release-paperless-token') return json(response, 401, { detail: 'Invalid token' });

  if (path === '/api/documents/' && request.method === 'GET') return json(response, 200, collection([...documents.values()]));
  if (path === '/api/tags/' && request.method === 'GET') {
    const name = url.searchParams.get('name__iexact')?.toLowerCase();
    return json(response, 200, collection(name ? tags.filter((item) => String(item.name).toLowerCase() === name) : tags));
  }
  if (path === '/api/correspondents/' && request.method === 'GET') return json(response, 200, collection([{ id: 1, name: 'Synthetic insurer' }]));
  if (path === '/api/document_types/' && request.method === 'GET') return json(response, 200, collection([{ id: 1, name: 'Letter' }]));
  if (path === '/api/custom_fields/' && request.method === 'GET') {
    const name = url.searchParams.get('name__iexact')?.toLowerCase();
    return json(response, 200, collection(name ? customFields.filter((item) => String(item.name).toLowerCase() === name) : customFields));
  }
  if (path === '/api/users/' && request.method === 'GET') return json(response, 200, collection([{ id: 1, username: 'release-owner' }]));

  if (path === '/api/tags/' && request.method === 'POST') {
    const body = await readBody(request); const item = { id: tags.length + 1, name: String(body.name || ''), color: body.color || '#8b7cff' }; tags.push(item); return json(response, 201, item);
  }
  if (path === '/api/custom_fields/' && request.method === 'POST') {
    const body = await readBody(request); const item = { id: customFields.length + 1, ...body }; customFields.push(item); return json(response, 201, item);
  }

  const documentMatch = path.match(/^\/api\/documents\/(\d+)\/$/);
  if (documentMatch) {
    const id = Number(documentMatch[1]); const item = documents.get(id);
    if (!item) return json(response, 404, { detail: 'Not found' });
    if (request.method === 'GET') {
      if (String(url.searchParams.get('fields') || '').includes('content')) groundedDocumentReads += 1;
      return json(response, 200, item);
    }
    if (request.method === 'PATCH') {
      const body = await readBody(request); const next = { ...item, ...body, id }; documents.set(id, next); return json(response, 200, next);
    }
  }

  return json(response, 404, { detail: `Unhandled release fixture route: ${request.method} ${path}` });
});

server.listen(port, '0.0.0.0', () => process.stdout.write(`release mock listening on ${port}\n`));
