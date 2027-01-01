'use strict';

const http = require('node:http');

/**
 * An OpenAI-compatible chat endpoint, and Ollama's /api/generate, that needs no key and costs nothing.
 *
 * @param {object} [options]
 * @param {number} [options.latencyMs] Delay before every answer.
 * @param {(request: object) => unknown} [options.reply] Assistant content for a request, also as a promise; objects are sent as JSON.
 *   `{ call: name, input }` asks for a tool instead.
 */
async function startFakeAi(options = {}) {
  const requests = [];
  const faults = [];
  const reply = options.reply || (() => ({
    title: 'Synthetic invoice',
    correspondent: 'Synthetic Insurance',
    tags: ['Invoice'],
    document_type: 'Invoice',
    document_date: '2026-02-03',
    language: 'en',
    custom_fields: {},
    confidence: { title: 0.9, tags: 0.9, correspondent: 0.9, document_type: 0.9, document_date: 0.9, custom_fields: 0.9, owner: 0.1 }
  }));

  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString('utf8');
    const multipart = String(request.headers['content-type']).startsWith('multipart/');
    const body = text && !multipart ? JSON.parse(text) : {};
    const send = (status, value, headers = {}) => {
      response.writeHead(status, { 'content-type': 'application/json', ...headers });
      response.end(JSON.stringify(value));
    };
    if (request.url.endsWith('/models')) return send(200, { object: 'list', data: [{ id: 'fake-model', object: 'model' }] });
    // OpenAI's Batch API: the answer is there at once.
    if (/\/(?:files|batches)(?:\/|$)/.test(request.url)) {
      requests.push({ path: request.url });
      if (request.url.endsWith('/files')) { await options.onUpload?.(); return send(200, { id: 'file-1', object: 'file' }); }
      if (request.url.endsWith('/batches')) return send(200, { id: 'batch-1', object: 'batch', status: 'completed', output_file_id: 'file-2' });
      return send(200, { custom_id: 'nobody' });
    }
    const ollama = request.url.endsWith('/api/generate');
    if (!ollama && !request.url.endsWith('/chat/completions')) return send(404, { error: { message: 'Not found' } });
    requests.push(body);
    if (options.latencyMs) await new Promise((resolve) => setTimeout(resolve, options.latencyMs));
    const fault = faults.find((entry) => entry.times > 0);
    if (fault) {
      fault.times -= 1;
      const message = typeof fault.message === 'function' ? fault.message(body, request.headers) : fault.message;
      return send(fault.status, { error: { message, type: 'injected' } }, fault.headers);
    }
    const base = { id: 'chatcmpl-fake', created: 0, model: body.model };
    const forcedTool = body.tool_choice?.function?.name;
    const content = await reply(body);
    if (ollama) return send(200, { response: typeof content === 'string' ? content : JSON.stringify(content), prompt_eval_count: 1200, eval_count: 80 });
    const asked = content && typeof content === 'object' && content.call;
    const message = asked
      ? { role: 'assistant', content: null, tool_calls: [{ index: 0, id: `call_${requests.length}`, type: 'function', function: { name: content.call, arguments: JSON.stringify(content.input || {}) } }] }
      : forcedTool
      ? { role: 'assistant', content: null, tool_calls: [{ id: 'call_fake', type: 'function', function: { name: forcedTool, arguments: '{"supported":true}' } }] }
      : { role: 'assistant', content: typeof content === 'string' ? content : JSON.stringify(content) };
    if (body.stream) {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta: message, finish_reason: null }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: asked ? 'tool_calls' : 'stop' }] })}\n\n`);
      return response.end('data: [DONE]\n\n');
    }
    return send(200, {
      ...base,
      object: 'chat.completion',
      choices: [{ index: 0, message, finish_reason: forcedTool || asked ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 1200, completion_tokens: 80, total_tokens: 1280 }
    });
  });
  await new Promise((resolve) => server.listen(options.port || 0, '127.0.0.1', resolve));

  return {
    options,
    url: `http://127.0.0.1:${server.address().port}/v1`,
    requests,
    /** Lets the next `times` completions fail; the message may be made from the request, as some gateways do. */
    fail: (status, message = 'Injected failure', times = 1, headers = {}) => faults.push({ status, message, times, headers }),
    clearFaults: () => { faults.length = 0; },
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); })
  };
}

module.exports = { startFakeAi };
