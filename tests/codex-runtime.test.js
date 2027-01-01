const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

// Runs the real Codex CLI against a local stand-in for the model. The CLI exits
// at once when Tagvico passes a setting it does not know, and a new release can
// bring new built-in tools, so neither shows up in a test with a fake SDK.
test('the bundled Codex CLI accepts the Tagvico settings and offers no shell or edit tools', { timeout: 180_000 }, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tagvico-codex-test-'));
  const requests = [];
  const server = http.createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    if (!request.url.endsWith('/responses')) {
      response.setHeader('content-type', 'application/json');
      return response.end('{"data":[],"models":[]}');
    }
    requests.push(JSON.parse(body));
    const message = {
      type: 'message', id: 'm1', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: 'stand-in reply', annotations: [] }]
    };
    const usage = {
      input_tokens: 1, output_tokens: 1, total_tokens: 2,
      input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 }
    };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of [
      { type: 'response.created', response: { id: 'r1', object: 'response', status: 'in_progress', output: [] } },
      { type: 'response.output_item.done', output_index: 0, item: message },
      { type: 'response.completed', response: { id: 'r1', object: 'response', status: 'completed', output: [message], usage } }
    ]) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    return response.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  fs.writeFileSync(path.join(home, 'config.toml'), [
    'model_provider = "standin"',
    '[model_providers.standin]',
    'name = "standin"',
    `base_url = "http://127.0.0.1:${server.address().port}/v1"`,
    'wire_api = "responses"',
    ''
  ].join('\n'));

  const config = require('../dist/config/config');
  const originalHome = config.codex.home;
  config.codex.home = home;
  t.after(() => { config.codex.home = originalHome; });
  const codexService = require('../dist/services/codexService');

  const { forModel } = require('../dist/services/modelGate');
  const reply = await forModel(() => codexService.generateText('hello', AbortSignal.timeout(170_000), {
    model: 'gpt-5.4-mini', reasoningEffort: 'low'
  }));

  assert.equal(reply, 'stand-in reply');
  assert.equal(requests.length, 1);
  const tools = (requests[0].tools || []).map(tool => tool.name || tool.type);
  assert.deepEqual(tools.filter(name => /shell|exec|stdin|patch|web_search|agent/.test(name)), []);
});
