const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const batchService = require('../dist/services/openaiBatchService');
const anthropicService = require('../dist/services/anthropicService');
const { normalizeProcessingMode } = require('../dist/services/processingMode');

test('processing modes fall back according to provider capabilities', () => {
  assert.equal(normalizeProcessingMode('flex', 'openai'), 'flex');
  assert.equal(normalizeProcessingMode('flex', 'anthropic'), 'standard');
  assert.equal(normalizeProcessingMode('batch', 'openai'), 'batch');
  assert.equal(normalizeProcessingMode('batch', 'anthropic'), 'batch');
  assert.equal(normalizeProcessingMode('batch', 'codex'), 'standard');
});

test('OpenAI requests from one scan share a batch', async () => {
  let inputLines = [];
  const client = {
    files: {
      async create({ file }) {
        inputLines = fs.readFileSync(file.path, 'utf8').trim().split(/\r?\n/).map(JSON.parse);
        return { id: 'file-input' };
      },
      async content() {
        return { async text() {
          return inputLines.map((line) => JSON.stringify({ custom_id: line.custom_id, response: {
            status_code: 200, body: { choices: [{ message: { content: '{"tags":[],"correspondent":"Test"}' } }], usage: {} }
          } })).join('\n');
        } };
      }
    },
    batches: {
      async create() { return { id: 'batch-test', status: 'completed', output_file_id: 'file-output' }; },
      async retrieve() { throw new Error('completed batches should not be polled'); }
    }
  };
  const results = await Promise.all([
    batchService.enqueue(client, { model: 'gpt-test', messages: [{ role: 'user', content: 'one' }] }),
    batchService.enqueue(client, { model: 'gpt-test', messages: [{ role: 'user', content: 'two' }] })
  ]);
  assert.equal(inputLines.length, 2);
  assert.equal(results.every((result) => result.choices[0].message.content.includes('Test')), true);
});

test('Anthropic requests from one scan share a batch', async () => {
  let requests = [];
  anthropicService.client = { messages: { batches: {
    async create(payload) { requests = payload.requests; return { id: 'anthropic-batch', processing_status: 'ended' }; },
    async retrieve() { throw new Error('ended batches should not be polled'); },
    async results() { return (async function* () {
      for (const request of requests) yield {
        custom_id: request.custom_id,
        result: { type: 'succeeded', message: { content: [{ type: 'text', text: '{}' }] } }
      };
    })(); }
  } } };
  const results = await Promise.all([
    anthropicService.enqueueBatch({ model: 'claude-test', messages: [], max_tokens: 10 }),
    anthropicService.enqueueBatch({ model: 'claude-test', messages: [], max_tokens: 10 })
  ]);
  assert.equal(requests.length, 2);
  assert.equal(results.length, 2);
});

test('Claude requests carry the reasoning setting in the form the model accepts', () => {
  const config = require('../dist/config/config');
  const previous = { model: config.anthropic.model, effort: process.env.AI_REASONING_EFFORT };
  const request = (model, effort) => {
    config.anthropic.model = model;
    process.env.AI_REASONING_EFFORT = effort;
    const { thinking, output_config, max_tokens } = anthropicService.buildRequest('text', [], [], []);
    return { thinking, output_config, headroom: max_tokens - Number(config.responseTokens || 1000) };
  };
  try {
    for (const model of ['claude-haiku-4-5', 'claude-haiku-4-5-20251001', 'claude-sonnet-4-20250514', 'claude-opus-4-6', 'claude-3-5-haiku-latest']) {
      assert.deepEqual(request(model, 'high'), { thinking: { type: 'enabled', budget_tokens: 8192 }, output_config: undefined, headroom: 8192 }, model);
      assert.deepEqual(request(model, 'auto'), { thinking: undefined, output_config: undefined, headroom: 0 }, model);
    }
    for (const model of ['claude-opus-4-7', 'claude-sonnet-5', 'claude-opus-5-6', 'claude-haiku-5-5-20261001']) {
      assert.deepEqual(request(model, 'high'), { thinking: { type: 'adaptive' }, output_config: { effort: 'high' }, headroom: 8192 }, model);
      assert.equal(request(model, 'minimal').output_config.effort, 'low');
      assert.equal(request(model, 'ultra').output_config.effort, 'max');
      assert.equal(request(model, 'auto').thinking, undefined);
    }
    assert.equal(request('claude-opus-4-8', 'auto').headroom, 0);
    assert.equal(request('claude-sonnet-5-6', 'auto').headroom, 8192, 'Claude 5 thinks by default');
  } finally {
    config.anthropic.model = previous.model;
    if (previous.effort === undefined) delete process.env.AI_REASONING_EFFORT; else process.env.AI_REASONING_EFFORT = previous.effort;
  }
});

test('the highest Claude effort level is sent instead of being refused by the SDK', async () => {
  const config = require('../dist/config/config');
  const previous = { ...config.anthropic, effort: process.env.AI_REASONING_EFFORT, fetch: global.fetch };
  let body;
  global.fetch = async (_url, init) => {
    body = JSON.parse(init.body);
    return new Response(JSON.stringify({ type: 'message', role: 'assistant', content: [{ type: 'text', text: 'done' }], usage: {} }), {
      headers: { 'content-type': 'application/json' }
    });
  };
  try {
    config.anthropic.apiKey = 'test-key';
    process.env.AI_REASONING_EFFORT = 'ultra';
    anthropicService.reset();
    assert.equal(await anthropicService.generateText('hello', { model: 'claude-opus-5-6' }), 'done');
    assert.deepEqual(body.output_config, { effort: 'max' });
    assert.ok(body.max_tokens > 32000);
  } finally {
    global.fetch = previous.fetch;
    config.anthropic.apiKey = previous.apiKey;
    if (previous.effort === undefined) delete process.env.AI_REASONING_EFFORT; else process.env.AI_REASONING_EFFORT = previous.effort;
    anthropicService.reset();
  }
});
