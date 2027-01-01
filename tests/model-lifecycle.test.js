const test = require('node:test');
const assert = require('node:assert/strict');
const { modelNotice } = require('../dist/services/modelLifecycle');
const { getDefaultModel, getProviderList } = require('../dist/services/providerCatalogService');
const registry = require('../dist/services/providerRegistry');
const { applyPersistedAiSelection } = require('../dist/services/managedAiSelection');
const today = new Date('2026-12-31T12:00:00Z');

test('a retired model is named with its replacement, per provider', () => {
  assert.match(modelNotice('codex', 'gpt-5.4-mini', today).message, /gpt-5\.4-mini was switched off by Codex with ChatGPT sign-in on 2026-08-31\. Choose gpt-6-luna/);
  assert.equal(modelNotice('openai', 'gpt-5.4-mini', today), null, 'the same model still works on the OpenAI API');
  assert.equal(modelNotice('openai', 'gpt-5-mini-2025-08-07', today).retired, true, 'dated ids count as their model');
  assert.equal(modelNotice('ollama-cloud', 'qwen3.5:397b-cloud', today).replacement, 'glm-5.3');
  assert.equal(modelNotice('ollama', 'qwen3.5:397b', today), null, 'local models never retire');
  assert.match(modelNotice('opencode', 'deepseek-v4-flash', today).message, /no longer offered by OpenCode Go/);
});

test('an announced shutdown is a warning until the day it happens', () => {
  const before = modelNotice('openai', 'gpt-4o-mini', today);
  assert.equal(before.retired, false);
  assert.match(before.message, /will be switched off by the OpenAI API on 2027-01-14/);
  assert.equal(modelNotice('openai', 'gpt-4o-mini', new Date('2027-01-14T00:00:00Z')).retired, true);
});

test('no default and no suggestion is a retired model', () => {
  for (const { id } of getProviderList()) {
    const models = [getDefaultModel(id), ...registry.getProviderDefinition(id).suggestedModels.map((model) => model.id)];
    for (const model of models) assert.equal(modelNotice(id, model, today), null, `${id}: ${model}`);
  }
});

test('the model chosen in the browser wins over the container environment for every provider', () => {
  for (const definition of registry.getProviderDefinitions()) {
    const key = definition.modelEnvironmentKey;
    const target = applyPersistedAiSelection({ [key]: 'from-compose' }, { TAGVICO_UI_MANAGED_AI_SELECTION: 'yes', [key]: 'from-settings' });
    assert.equal(target[key], 'from-settings', key);
  }
});

test('the OpenCode and OpenRouter lists only offer models that can answer a chat request', async (t) => {
  const originalFetch = global.fetch;
  t.after(() => { global.fetch = originalFetch; });
  global.fetch = async () => Response.json({ data: [
    { id: 'glm-5.3-flash', type: 'chat', api: { 'chat-completions': {} }, limit: { context: 1000000 }, capabilities: { reasoning: { effort: ['low', 'high'] } } },
    { id: 'gpt-6-luna', type: 'chat', api: { responses: {} } },
    { id: 'jev-1.16', type: 'decision', api: { systemone: {} } },
    { id: 'embedder', type: 'embedding' },
    { id: 'painter', architecture: { output_modalities: ['image'] } },
    { id: 'writer', architecture: { output_modalities: ['text'] }, context_length: 32000 }
  ] });
  const models = await registry.discoverOpenAIModels(registry.getProviderDefinition('opencode'), { OPENCODE_API_KEY: 'test' });
  assert.deepEqual(models.map((model) => [model.id, model.contextWindow]), [['glm-5.3-flash', 1000000], ['writer', 32000]]);
  assert.deepEqual(models[0].options[0].values.map((value) => value.id), ['low', 'high']);
});
