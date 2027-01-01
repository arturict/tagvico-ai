// An OpenAI-compatible endpoint with scripted answers, and the address Ollama has for filing. It never leaves this machine and needs no
// real key. Answers streaming and plain requests, because the two versions ask differently.
import http from 'node:http';

export const FAKE_KEY = 'contract-ai-key';
export const FAKE_MODEL = 'contract-model';

/** What the "model" files every document as. Tests may replace it. */
export const filing = {
  title: 'Electricity bill August',
  correspondent: 'Contract Power Ltd',
  tags: ['Energy'],
  document_type: 'Invoice',
  document_date: '2026-08-03',
  language: 'en',
  custom_fields: {},
  confidence: { title: 0.95, tags: 0.9, correspondent: 0.9, document_type: 0.95, document_date: 0.95, custom_fields: 0.5, owner: 0.1 }
};

/**
 * What happens to the next requests to file a document. `during` runs while Tagvico waits for the
 * answer; `answer` replaces it: `{ text }`, or `{ status, message }` for an error.
 */
export const script = { during: null, answer: null };

async function decide(body) {
  const messages = body.messages || [];
  const forced = body.tool_choice?.function?.name;
  if (forced) {
    const schema = body.tools.find((tool) => tool.function.name === forced).function.parameters;
    return { tool: forced, input: Object.fromEntries(Object.keys(schema.properties).map((name) => [name, true])) };
  }
  const text = (message) => typeof message?.content === 'string'
    ? message.content
    : (message?.content || []).map((part) => part.text || '').join('\n');
  const system = text(messages.find((message) => message.role === 'system'));
  if (!/chat assistant of Tagvico/.test(system)) {
    await script.during?.(messages);
    return script.answer ?? { text: `\`\`\`json\n${JSON.stringify(filing)}\n\`\`\`` };
  }
  const last = messages.at(-1);
  const question = text(messages.filter((message) => message.role === 'user').at(-1));
  if (last.role === 'tool') {
    const result = text(last);
    if (/how many/i.test(question)) return { text: `You have ${JSON.parse(result).count} documents. [doc:999999]` };
    return { text: 'It waits for your approval. Nothing has changed yet.' };
  }
  if (/how many/i.test(question)) return { tool: 'count_documents', input: {} };
  const read = question.match(/read document (\d+)/i);
  if (read) return { tool: 'get_document', input: { documentId: Number(read[1]) } };
  const tag = question.match(/create the tag (\S+)/i);
  if (tag) return { tool: 'propose_tag_create', input: { name: tag[1], reason: 'The user asked for it.' } };
  const about = question.match(/create an action for document (\d+)/i);
  if (about) return { tool: 'propose_action', input: { paperlessDocumentId: Number(about[1]), title: 'Made by the chat' } };
  const gone = question.match(/delete the tag (\S+)/i);
  if (gone) return { tool: 'propose_tag_delete', input: { tagName: gone[1], reason: 'The user asked for it.' } };
  if (/fail now/i.test(question)) return { status: 401 };
  return { text: 'Hello from the contract model.' };
}

export function startFakeAi(port, host = '0.0.0.0') {
  const requests = [];
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : {};
    requests.push({ path: request.url, body });
    const json = (status, value) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(value));
    };
    if (request.headers.authorization !== `Bearer ${FAKE_KEY}`) return json(401, { error: { message: 'bad key' } });
    if (request.url === '/v1/models') return json(200, { object: 'list', data: [{ id: FAKE_MODEL, object: 'model' }] });
    if (request.url === '/api/generate') {
      const plan = await decide({ messages: [{ role: 'system', content: body.system }, { role: 'user', content: body.prompt }] });
      if (plan.status) return json(plan.status, { error: plan.message || 'scripted failure' });
      return json(200, { model: body.model, response: plan.text, done: true, done_reason: 'stop', prompt_eval_count: 11, eval_count: 7 });
    }
    if (request.url !== '/v1/chat/completions') return json(404, { error: { message: 'not here' } });
    const plan = await decide(body);
    if (plan.status) return json(plan.status, { error: { message: plan.message || 'scripted failure' } });
    const call = plan.tool && [{ index: 0, id: `call_${requests.length}`, type: 'function', function: { name: plan.tool, arguments: JSON.stringify(plan.input) } }];
    const reason = call ? 'tool_calls' : 'stop';
    const base = { id: `chat-${requests.length}`, created: 0, model: body.model };
    const usage = { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 };
    if (!body.stream) {
      return json(200, { ...base, object: 'chat.completion', choices: [{ index: 0, finish_reason: reason, message: { role: 'assistant', content: plan.text ?? null, ...(call ? { tool_calls: call } : {}) } }], usage });
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (value) => response.write(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', ...value })}\n\n`);
    send({ choices: [{ index: 0, delta: { role: 'assistant', ...(call ? { tool_calls: call } : { content: plan.text }) }, finish_reason: null }] });
    send({ choices: [{ index: 0, delta: {}, finish_reason: reason }], usage });
    response.end('data: [DONE]\n\n');
  });
  return new Promise((resolve) => server.listen(port, host, () => resolve({ requests, port: server.address().port, close: () => new Promise((done) => { server.closeAllConnections(); server.close(done); }) })));
}
