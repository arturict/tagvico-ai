'use strict';

// Two questions every path has to ask: may this text go to an AI provider
// (services/modelGate.ts), and may this document be changed
// (services/paperlessWrite.ts). These tests fail when a new path goes around them.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startRuntime } = require('./fixtures/runtime');

const root = path.join(__dirname, '..');
const TEXT = 'A synthetic document with enough text to be analysed.';
let runtime;
test.before(async () => {
  runtime = await startRuntime({ env: { IGNORE_TAGS: 'Private', OLLAMA_MODEL: 'fake-model', TAGVICO_WRITE_MODE: 'automatic' } });
  runtime.config.ollama.apiUrl = runtime.ai.url.replace(/\/v1$/, '');
  runtime.paperless.add('tags', { id: 9, name: 'Private' });
});
test.after(() => runtime.close());
test.beforeEach(() => { runtime.ai.requests.length = 0; runtime.paperless.requests.length = 0; });

const sources = (directory) => fs.readdirSync(path.join(root, directory), { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name))
  .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)));
const code = (file) => fs.readFileSync(path.join(root, file), 'utf8');

const OUTGOING = /\bfetch\(|\baxios(?:\.\w+)?[<(]|\.(?:completions|responses|batches|files)\.create\(|\.sendAndWait\(|\bthread\.run\(|\bstreamText\(|\bgenerateText\(\{/;
const GATE = /assertMaySendToModel\(\)|checkedFetch\(/;

/** Files with requests that carry no document text to an AI provider, and why. Add one only when that is true. */
const NO_DOCUMENT_TEXT = {
  'services/paperlessHttp.ts': 'the Paperless client itself',
  'services/paperlessWrite.ts': 'uses the Paperless client',
  'services/paperlessService.ts': 'uses the Paperless client',
  'services/paperlessIdentityService.ts': 'signs a member in to Paperless',
  'services/setupService.ts': 'tries a connection with fixed text',
  'services/providerRegistry.ts': 'lists models',
  'services/chatgptPlanAuthService.ts': 'signs in',
  'services/chatgptPlanFetch.ts': 'is wrapped by checkedFetch() in model-runtime.ts',
  'services/externalApiService.ts': 'reads extra data from an address of the operator',
  'services/channelSettingsService.ts': 'tests a bot token',
  'services/telegramBotService.ts': 'talks to Telegram',
  'services/discordBotService.ts': 'loads an attachment from Discord',
  'services/telemetryService.ts': 'counts without content',
  'routes/setup.ts': 'tries a Paperless address',
  'src/lib/server/agent/session-runtime.ts': 'uses the models of model-runtime.ts'
};

test('every file that talks to an AI provider asks the gate first', () => {
  const files = ['services', 'routes', 'models', 'src/lib/server'].flatMap(sources).filter((file) => OUTGOING.test(code(file)));
  assert.ok(files.length > 15);
  for (const file of files.filter((name) => !/TAGVICO_BACKEND_URL/.test(code(name)))) {
    assert.ok(GATE.test(code(file)) || NO_DOCUMENT_TEXT[file], `${file} sends requests: call assertMaySendToModel() before it, or say in this list why no document text leaves`);
  }
  for (const file of sources('src/app/api').filter((name) => OUTGOING.test(code(name)))) {
    assert.match(code(file), /TAGVICO_BACKEND_URL/, `${file} may only talk to the backend`);
  }
});

test('every model the chat can use has the check in its requests', () => {
  const models = code('src/lib/server/agent/model-runtime.ts');
  assert.equal(models.match(/createOpenAI(?:Compatible)?\(\{/g).length, models.match(/fetch: checkedFetch\(/g).length);
});

test('every provider reads a filing answer through the same check', () => {
  for (const file of sources('services').filter((name) => /\basync analyzeDocument\(/.test(code(name)))) {
    // The first only describes the interface; TypeSafe returns choices from fixed lists.
    if (['services/providerAdapter.ts', 'services/typesafeService.ts'].includes(file)) continue;
    assert.match(code(file), /[fF]ilingAnswer\(/, file);
  }
});

test('only one file knows how to sign a request to Paperless', () => {
  const allowed = new Set(['services/paperlessHttp.ts', 'services/paperlessIdentityService.ts', 'services/setupService.ts', 'routes/setup.ts']);
  const signing = ['services', 'routes', 'models', 'src'].flatMap(sources).filter((file) => /`Token \$\{/.test(code(file)));
  assert.deepEqual(signing.filter((file) => !allowed.has(file)), []);
});

test('no provider sends text outside forModel()', async () => {
  const { load } = runtime;
  for (const name of ['customService', 'ollamaService', 'openaiService']) {
    const service = load(`services/${name}.js`);
    const { error } = await service.analyzeDocument(TEXT, [], [], [], 1);
    assert.ok(error, name);
    await assert.rejects(service.generateText('text of a document'), undefined, name);
  }
  const { generateWith } = load('services/textGenerationService.js');
  await assert.rejects(async () => generateWith('compatible', 'fake-model', 'text of a document'));
  assert.equal(runtime.ai.requests.length, 0);
});

test('inside forModel() an excluded document cannot be read in any way', async () => {
  const { forModel } = runtime.load('services/modelGate.js');
  const service = runtime.load('services/paperlessService.js');
  runtime.paperless.addDocument({ id: 1, title: 'Diary', content: 'secret', tags: [9] });
  runtime.paperless.addDocument({ id: 2, title: 'Bill', content: 'open' });
  service.initialize();
  await forModel(async () => {
    await assert.rejects(service.getDocument(1), /ignore tag/);
    await assert.rejects(service.getDocument(1, 'id,content'), /ignore tag/);
    for (const part of ['download', 'preview', 'thumb', 'notes']) await assert.rejects(service.client.get(`/documents/1/${part}/`), /Read the document itself/, part);
    const { data } = await service.client.get('/documents/', { params: { fields: 'id,content' } });
    assert.deepEqual(data.results.map(({ id }) => id), [2]);
    assert.equal((await service.getDocument(2)).title, 'Bill');
  });
});

test('the Paperless client refuses a change of a document that was not checked', async () => {
  const service = runtime.load('services/paperlessService.js');
  runtime.paperless.addDocument({ id: 3, title: 'Old', content: TEXT });
  service.initialize();
  for (const [method, url] of [['patch', '/documents/3/'], ['put', '/documents/3/'], ['delete', '/documents/3/'], ['post', '/documents/3/notes/'], ['post', '/documents/bulk_edit/'], ['patch', 'documents/3/']]) {
    await assert.rejects(service.client.request({ method, url, data: {} }), /changeDocument/, `${method} ${url}`);
  }
  assert.deepEqual(runtime.paperless.changes(), []);
  await service.changeDocument(3, () => ({ title: 'New' }));
  assert.equal(runtime.paperless.document(3).title, 'New');
});

test('every table about documents belongs to one Paperless', () => {
  const { documents } = runtime;
  const db = documents.getDatabase();
  const bound = new Set(documents.PAPERLESS_TABLES);
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").pluck().all();
  for (const table of tables) {
    const columns = db.pragma(`table_info(${table})`).map(({ name }) => name);
    const parents = db.pragma(`foreign_key_list(${table})`).map((key) => key.table);
    const aboutDocuments = columns.some((name) => /document_id|_tag_id$|^tag_id/.test(name)) || parents.some((parent) => bound.has(parent));
    if (aboutDocuments) assert.ok(bound.has(table), `${table} holds ids of one Paperless: add it to PAPERLESS_TABLES`);
  }
  for (const table of bound) assert.ok(tables.includes(table), table);
});

test('the database refuses a record of work that began with another Paperless', async () => {
  const { documents, load } = runtime;
  const { bindPaperless } = load('services/paperlessConnection.js');
  await bindPaperless({ generation: 7 }, async () => {
    await assert.rejects(async () => documents.addToOcrQueue(5, 'Late', 'manual'), /another Paperless/);
    await Promise.resolve(documents.addProcessedDocument(5, 'Late')).catch(() => {});
  });
  assert.equal(await documents.isDocumentProcessed(5), false);
});

test('a bot question never shows the model a document with an ignore tag', async () => {
  const { TelegramPaperlessClient } = require('../dist/services/telegramPaperlessClient.js');
  const { answerDocumentQuestion } = require('../dist/services/companionBotInternals.js');
  runtime.paperless.addDocument({ id: 11, title: 'Rent', content: 'rent for the flat, private note', tags: [9] });
  runtime.paperless.addDocument({ id: 12, title: 'Rent reminder', content: 'rent is due' });
  const prompts = [];
  const ai = { generateText: async (prompt) => { prompts.push(prompt); return prompts.length === 1 ? '{"query":"rent"}' : 'It is due [doc:12]'; } };
  const client = new TelegramPaperlessClient(runtime.paperless.apiUrl, runtime.paperless.token);
  const result = await answerDocumentQuestion(ai, client, [], 'When is the rent due?', 5);
  assert.deepEqual(result.documents.map(({ id }) => id), [12]);
  assert.match(prompts[1], /rent is due/);
  assert.doesNotMatch(prompts.join(''), /private note/);
});
