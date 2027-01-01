const test = require('node:test');
const assert = require('node:assert/strict');
const { startRuntime } = require('./fixtures/runtime');

let runtime;
test.before(async () => { runtime = await startRuntime(); });
test.after(() => runtime.close());

const names = { tags: ['Invoice', 'Contract'], correspondents: ['City Power'], documentTypes: ['Letter'] };
const systemOf = (request) => request.messages.find((message) => message.role === 'system').content;

/** Runs `action` with changed settings and puts the old ones back. */
async function withConfig(changes, action) {
  const previous = Object.fromEntries(Object.keys(changes).map((key) => [key, runtime.config[key]]));
  Object.assign(runtime.config, changes);
  try { return await action(); } finally { Object.assign(runtime.config, previous); }
}

test('a model that may only use existing names is told which ones exist', async () => {
  const { existingNames } = runtime.load('services/filingPrompt.js');
  assert.equal(existingNames(names), '', 'by default names stay out of the prompt');
  await withConfig({ restrictToExistingTags: 'yes' }, () => {
    const text = existingNames(names);
    assert.match(text, /tags \(choose only from this list.*\): Invoice, Contract/);
    assert.doesNotMatch(text, /City Power/);
  });
  await withConfig({ useExistingData: 'yes' }, () => assert.match(existingNames(names), /City Power[\s\S]*Letter/));
});

test('the restricted names and the Paperless fields reach the AI request', async () => {
  runtime.paperless.add('custom_fields', { id: 71, name: 'Amount', data_type: 'monetary', extra_data: { default_currency: 'CHF' } });
  runtime.load('services/customFieldsService.js').invalidate();
  await withConfig({ restrictToExistingTags: 'yes', aiProvider: 'compatible' }, async () => {
    const answer = await runtime.load('services/modelGate.js').forModel(() => runtime.load('services/customService.js').analyzeDocument('Invoice from City Power', names.tags, names.correspondents, names.documentTypes, 'x', 'Prefer short titles.'));
    assert.equal(answer.error, undefined);
  });
  const system = systemOf(runtime.ai.requests.at(-1));
  assert.match(system, /Invoice, Contract/);
  assert.match(system, /"name": "Amount"/);
  assert.match(system, /Prefer short titles\./);
  assert.doesNotMatch(system, /%CUSTOMFIELDS%/);
});

test('switched-off custom fields are not asked for', async () => {
  const { filingPrompt } = runtime.load('services/filingPrompt.js');
  await withConfig({ limitFunctions: { ...runtime.config.limitFunctions, activateCustomFields: 'no' } }, async () => {
    const { system, fieldNames } = await filingPrompt(names);
    assert.doesNotMatch(system, /Amount/);
    assert.deepEqual(fieldNames, []);
  });
});

test('Ollama gets the names, the fields and the request instructions once', async () => {
  const ollama = runtime.load('services/ollamaService.js');
  await withConfig({ restrictToExistingTags: 'yes' }, async () => {
    const prompt = await ollama._buildPrompt('the document', names, null, 'Prefer short titles.');
    for (const part of [/Invoice, Contract/, /"name": "Amount"/, /Prefer short titles\./, /"the document"$/]) assert.match(prompt, part);
  });
});

test('the ChatGPT plan can fill in custom fields', async () => {
  const { filingSchema } = runtime.load('services/filingPrompt.js');
  const field = filingSchema(['Amount', 'Due']).properties.custom_fields.items;
  assert.deepEqual(field.properties.field_name.enum, ['Amount', 'Due']);
  const { convertSuggestions } = runtime.load('services/customFieldsService.js');
  const merged = await convertSuggestions([{ field_name: 'Amount', value: '12.50' }], async () => null);
  assert.deepEqual(merged.map((entry) => entry.field), [71], 'the list form of the strict schema is understood');
});

test('a retired model is named in the scan result', async () => {
  runtime.ai.fail(400, 'The model `deepseek-v4-flash` does not exist', 5);
  runtime.paperless.addDocument({ content: 'A synthetic document with enough text to be analysed by the model.' });
  await withConfig({ aiProvider: 'opencode', aiModel: 'deepseek-v4-flash', opencode: { apiUrl: runtime.ai.url, apiKey: 'fake', model: 'deepseek-v4-flash' } }, async () => {
    const result = await runtime.pipeline.runScan('manual');
    assert.equal(result.stopped, true);
    assert.match(result.error, /no longer offered by OpenCode Go\. Choose glm-5\.3-flash/);
    assert.equal(runtime.ai.requests.length > 0, true);
  });
  runtime.ai.clearFaults();
});
