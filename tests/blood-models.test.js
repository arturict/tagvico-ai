const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { getDefaultModel } = require('../dist/services/providerCatalogService');
const registry = require('../dist/services/providerRegistry');

const read = (name) => fs.readFileSync(path.join(__dirname, '../blood/src', name), 'utf8');

// Whoever changes between the versions keeps the same models, also without a saved choice.
test('the Blood version starts with the same models and addresses', () => {
  const source = read('ai.blood');
  const providers = [...source.matchAll(/^ {8}"([a-z-]+)" => Model \{.*$/gm)];
  assert.deepEqual(providers.map(([, id]) => id).sort(), ['ollama', 'ollama-cloud', 'openai', 'opencode', 'openrouter']);
  for (const [line, id] of providers) {
    const key = registry.getProviderDefinition(id).modelEnvironmentKey;
    const model = line.match(new RegExp(`c\\.or\\("${key}", (?:c\\.or\\("AI_MODEL", )?"([^"]+)"`))?.[1];
    assert.equal(model, getDefaultModel(id), id);
  }
  assert.ok(source.includes(`c.or("OPENCODE_BASE_URL", "${registry.OPENCODE_BASE_URL}")`));
  assert.ok(read('providers.blood').includes(`"OPENCODE_BASE_URL", "${registry.OPENCODE_BASE_URL}"`));
});

test('the Blood version suggests the same models', () => {
  const lines = read('providers.blood').split('Provider { id: "').slice(1);
  for (const id of ['openrouter', 'openai', 'compatible', 'ollama', 'ollama-cloud', 'opencode']) {
    const line = lines.find((entry) => entry.startsWith(`${id}"`));
    const suggested = [...line.match(/suggested: \[([^\]]*)\]/)[1].matchAll(/"([^"]+)"/g)].map(([, model]) => model);
    assert.deepEqual(suggested, registry.getProviderDefinition(id).suggestedModels.map((model) => model.id), id);
  }
});
