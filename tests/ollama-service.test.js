const test = require('node:test');
const assert = require('node:assert/strict');

const ollamaService = require('../dist/services/ollamaService');
const { forModel } = require('../dist/services/modelGate');

test('structured Ollama analysis disables thinking so JSON is returned in response', async () => {
  let capturedBody = null;
  const originalClient = ollamaService.client;
  const originalRefreshConfig = ollamaService.refreshConfig;
  ollamaService.refreshConfig = () => {};
  ollamaService.client = {
    post: async (_url, body) => {
      capturedBody = body;
      return { data: { response: '{"tags":[]}' } };
    }
  };

  try {
    await forModel(() => ollamaService._callOllamaAPI('prompt', 'system', 4096, {
      type: 'object',
      properties: { tags: { type: 'array', items: { type: 'string' } } }
    }));
    assert.equal(capturedBody.think, false);
  } finally {
    ollamaService.client = originalClient;
    ollamaService.refreshConfig = originalRefreshConfig;
  }
});

test('Ollama token counts are preserved for history and review metrics', () => {
  assert.deepEqual(ollamaService._metricsFromOllamaResponse({
    prompt_eval_count: 321,
    eval_count: 45
  }), {
    promptTokens: 321,
    completionTokens: 45,
    totalTokens: 366
  });
  assert.deepEqual(ollamaService._metricsFromOllamaResponse({}), {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0
  });
});

// A small model that has written "de" first stays in German, even when a person asked for English.
test('Ollama answers with the language first unless a person wrote instructions', async () => {
  const originalClient = ollamaService.client;
  const keys = ['SYSTEM_PROMPT', 'CUSTOM_PROMPT', 'TAGVICO_CUSTOM_PROMPT'];
  const saved = keys.map((key) => [key, process.env[key]]);
  for (const key of keys) delete process.env[key];
  const fields = [];
  const client = {
    post: async (_url, body) => {
      fields.push(Object.keys(body.format.properties));
      return { data: { response: '{"tags":[],"correspondent":null}' } };
    }
  };
  ollamaService.refreshConfig();
  ollamaService.client = client;
  const firstField = async (requestPrompt) => {
    await forModel(() => ollamaService.analyzeDocument('Rechnung', [], [], [], '1', requestPrompt));
    return fields.at(-1)[0];
  };
  try {
    assert.equal(await firstField(null), 'language');
    assert.equal(await firstField('Titles in English.'), 'title');
    for (const key of keys) {
      process.env[key] = ' \n ';
      assert.equal(await firstField(' '), 'language', `${key} with only spaces`);
      process.env[key] = 'Titles in English.';
      assert.equal(await firstField(null), 'title', key);
      delete process.env[key];
    }
    Object.assign(process.env, { CUSTOM_PROMPT: '  ', TAGVICO_CUSTOM_PROMPT: 'Titles in English.' });
    assert.equal(await firstField(null), 'title', 'the older name counts when CUSTOM_PROMPT has only spaces');
    assert.equal(new Set(fields.map((names) => [...names].sort().join())).size, 1, 'the same fields each time');
  } finally {
    ollamaService.client = originalClient;
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
