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

/** The code without its comments and type imports, so an example in one does not count. */
const bare = (file) => code(file).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$|^import type .*$/gm, '');
/** Every way to send something out of this process or to start a program that does, also under another name. */
const TRANSPORT = new RegExp([
  String.raw`(?<![\w.])fetch\(|: fetch\b|, fetch\)|\? fetch\b|= fetch\b`,
  String.raw`\baxios(?:\.(?:get|post|put|patch|delete|head|request|create|postForm|putForm))?[<(]`,
  String.raw`\bhttps?\.(?:request|get)\(|new WebSocket\(`,
  String.raw`new OpenAI\(|\.OpenAI\)\(|\bcreate(?:OpenAI(?:Compatible)?|Anthropic|GoogleGenerativeAI|Gateway)\(`,
  String.raw`\b(?:spawn|execFile)\(|\.sendAndWait\(|\bthread\.run\(`,
  String.raw`(?:from |require\(|[iI]mport\()'(?:axios|openai|undici|(?:node:)?(?:https?|http2|net|tls|child_process)|@ai-sdk/[\w-]+)'`
].join('|'), 'g');

/**
 * Every file that uses one, with the exact number of places (the import counts too). Requests with text for an
 * AI provider go through modelFetch() or modelPost(), requests to Paperless
 * through createPaperlessClient(). When this test fails, use those. Raise a
 * number only for a request that carries no text of a document, and say why.
 */
const TRANSPORTS = {
  'services/modelGate.ts': [2, 'modelFetch() itself'],
  'services/paperlessHttp.ts': [2, 'createPaperlessClient() itself'],
  'services/openaiService.ts': [5, 'OpenAI clients, each with fetch: modelFetch'],
  'services/customService.ts': [5, 'an OpenAI client and an AI SDK provider with modelFetch, and a "Ping"'],
  'services/tagUnificationInference.ts': [8, 'AI SDK providers with modelFetch'],
  'src/lib/server/agent/model-runtime.ts': [5, 'AI SDK providers with chatFetch()'],
  'services/codexService.ts': [2, 'asks the gate right before each turn'],
  'services/copilotService.ts': [2, 'asks the gate right before each turn'],
  'services/chatgptPlanService.ts': [2, 'lists models, and tries one with "Reply with exactly: OK"'],
  'services/typesafeService.ts': [1, 'the "ping" of the connection check'],
  'services/ollamaService.ts': [2, 'the client modelPost() uses'],
  'services/setupService.ts': [7, 'tries a connection with fixed text'],
  'services/providerRegistry.ts': [1, 'lists models'],
  'services/chatgptPlanAuthService.ts': [3, 'signs in'],
  'services/codexAuthService.ts': [4, 'signs in'],
  'services/copilotAuthService.ts': [2, 'signs in'],
  'services/ocrService.ts': [2, 'runs pdftoppm on this machine'],
  'services/paperlessIdentityService.ts': [4, 'signs a member in to Paperless'],
  'services/externalApiService.ts': [4, 'reads extra data from an address of the operator'],
  'services/channelSettingsService.ts': [3, 'tests a bot token'],
  'services/telegramBotService.ts': [4, 'talks to Telegram'],
  'services/discordBotService.ts': [2, 'loads an attachment from Discord'],
  'services/telemetryService.ts': [2, 'counts without content'],
  'services/paperlessService.ts': [1, 'recognises errors of the Paperless client'],
  'services/pricingCatalog.ts': [2, 'loads the public price list'],
  'routes/setup.ts': [3, 'tries a Paperless address'],
  'src/app/(app)/documents/[id]/page.tsx': [1, 'recognises errors of the Paperless client'],
  'src/lib/server/system.ts': [1, 'asks the backend for its health'],
  'src/lib/server/manual-backend.ts': [1, 'talks to the backend']
};

/** What is wrong with the way this code sends requests, or null. */
function transportProblem(file, text) {
  const found = (text.match(TRANSPORT) || []).length;
  if (found !== (TRANSPORTS[file]?.[0] || 0)) return `${file} has ${found} transports instead of ${TRANSPORTS[file]?.[0] || 0}: ${text.match(TRANSPORT)}`;
  if (file === 'services/setupService.ts') return null;
  const clients = (text.match(/new OpenAI\(|\bcreateOpenAI(?:Compatible)?\(/g) || []).length;
  const checked = (text.match(/fetch: (?:modelFetch|send|chatFetch\([^)]*\)+)/g) || []).length;
  if (clients !== checked) return `${file}: every AI client needs fetch: modelFetch`;
  const turns = (text.match(/\.sendAndWait\(|\bthread\.run\(/g) || []).length;
  const asked = (text.match(/assertMaySendToModel\(\);\s*const \w+ = await \w+\.(?:sendAndWait|run)\(/g) || []).length;
  return turns === asked ? null : `${file}: call assertMaySendToModel() right before each turn`;
}

test('nothing leaves the app except by the known ways', () => {
  const files = ['services', 'routes', 'models', 'src/lib/server'].flatMap(sources).concat('server.ts');
  // Pages and routes of the web server may also talk to the backend.
  files.push(...sources('src/app').filter((file) => !/TAGVICO_BACKEND_URL/.test(code(file))));
  for (const file of files) assert.equal(transportProblem(file, bare(file)), null);
  for (const file of Object.keys(TRANSPORTS)) assert.ok(files.includes(file), `${file} is gone: take it off the list`);
});

test('the check above notices one more request, also in a file that has the gate already', () => {
  const [custom, openai, ocr, pipeline] = ['customService', 'openaiService', 'ocrService', 'documentPipeline'].map((name) => `services/${name}.ts`);
  const insertions = [
    [custom, 'await fetch(`${apiUrl}/chat/completions`, { method: "POST", body: content });'],
    [ocr, 'await axios.post(`${baseUrl}/ocr`, { content });'],
    [openai, 'new OpenAI({ apiKey, baseURL });'],
    [pipeline, "require('axios').post(url, content); axios.post(url, content);"],
    [pipeline, 'http.request(url).end(content);'],
    ['services/codexService.ts', 'await thread.run(content);']
  ];
  for (const [file, line] of insertions) assert.ok(transportProblem(file, `${bare(file)}\n${line}`), line);
  // A client that loses its fetch keeps the same number of transports.
  assert.ok(transportProblem(openai, bare(openai).replace('fetch: modelFetch,', '')));
  assert.ok(transportProblem('services/codexService.ts', bare('services/codexService.ts').replace('assertMaySendToModel();', '')));
});

test('a real request to the AI without the gate is noticed, whatever sends it', async () => {
  const axios = require('axios');
  const { forModel, modelFetch, modelPost } = runtime.load('services/modelGate.js');
  const url = `${runtime.ai.url}/chat/completions`;
  const body = JSON.stringify({ model: 'fake-model', messages: [{ role: 'user', content: TEXT }] });
  const init = { method: 'POST', headers: { 'content-type': 'application/json' }, body };
  await forModel(async () => {
    await modelFetch(url, init);
    await modelPost(url, body, { headers: init.headers });
  });
  assert.deepEqual(runtime.unchecked, []);
  // Being inside forModel() is not enough.
  await forModel(async () => {
    await fetch(url, init);
    await axios.post(url, body, { headers: init.headers });
  });
  assert.equal(runtime.unchecked.splice(0).length, 2);
  await assert.rejects(modelFetch(url, init), /inside forModel/);
  await assert.rejects(modelPost(url, body, {}), /inside forModel/);
  assert.equal(runtime.ai.requests.length, 4);
});

/** Sets another Paperless address while `work` runs, and puts the old one back. */
async function withNewAddress(work) {
  const before = process.env.PAPERLESS_API_URL;
  const change = () => { process.env.PAPERLESS_API_URL = 'http://another-paperless:8000/api'; };
  try { return await work(change); } finally { process.env.PAPERLESS_API_URL = before; }
}

test('a request the OpenAI client repeats by itself is checked again', async () => {
  const { forModel } = runtime.load('services/modelGate.js');
  const service = runtime.load('services/openaiService.js');
  const { aiProvider, openrouter } = runtime.config;
  Object.assign(runtime.config, { aiProvider: 'openrouter', openrouter: { ...openrouter, apiKey: 'fake', baseUrl: runtime.ai.url, model: 'fake-model' } });
  service.reset();
  try {
    runtime.ai.fail(503);
    await forModel(() => service.generateText(TEXT));
    assert.equal(runtime.ai.requests.length, 2, 'the client does repeat it');
    runtime.ai.requests.length = 0;
    await withNewAddress(async (change) => {
      runtime.ai.fail(503, () => { change(); return 'busy'; });
      await assert.rejects(forModel(() => service.generateText(TEXT)), /its records belong to/);
    });
    assert.equal(runtime.ai.requests.length, 1);
  } finally {
    runtime.ai.clearFaults();
    Object.assign(runtime.config, { aiProvider, openrouter });
    service.reset();
  }
});

test('a batch is not created when the Paperless address changed during its upload', async () => {
  const { forModel } = runtime.load('services/modelGate.js');
  const service = runtime.load('services/openaiService.js');
  const { aiProvider, processingMode, openai } = runtime.config;
  process.env.OPENAI_BASE_URL = runtime.ai.url;
  Object.assign(runtime.config, { aiProvider: 'openai', processingMode: 'batch', openai: { ...openai, apiKey: 'fake', model: 'gpt-5.4' } });
  service.reset();
  const sent = () => runtime.ai.requests.map((request) => request.path);
  const analyze = () => forModel(() => service.analyzeDocument(TEXT, [], [], [], 1));
  try {
    await analyze();
    assert.deepEqual(sent().slice(0, 2), ['/v1/files', '/v1/batches']);
    runtime.ai.requests.length = 0;
    await withNewAddress(async (change) => {
      runtime.ai.options.onUpload = change;
      await assert.rejects(analyze(), /its records belong to/);
    });
    assert.deepEqual(sent(), ['/v1/files']);
  } finally {
    delete runtime.ai.options.onUpload;
    delete process.env.OPENAI_BASE_URL;
    Object.assign(runtime.config, { aiProvider, processingMode, openai });
    service.reset();
  }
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
    for (const url of [`${runtime.paperless.apiUrl}/documents/1/`, '/tags/../documents/1/', '/documents/1', '/documents/1?fields=content']) await assert.rejects(service.client.get(url), /plain path|ignore tag|see every tag/, url);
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
  // Written in another way it is still the same document.
  for (const url of [`${runtime.paperless.apiUrl}/documents/3/`, `${runtime.paperless.apiUrl.replace('http:', '')}/documents/3/`, '/tags/../documents/3/', './documents/3/', '/%64ocuments/3/', '//documents/3/', '/documents%2F3/', '/tags/..%2fdocuments/3/', '/documents/3']) {
    await assert.rejects(service.client.patch(url, { title: 'Around the check' }), /plain path|changeDocument/, url);
  }
  await assert.rejects(service.client.patch('/documents/3/', { title: 'Elsewhere' }, { baseURL: 'http://elsewhere:8000/api' }), /plain path/);
  assert.deepEqual(runtime.paperless.requests, []);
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
  await bindPaperless({ connection: 'of-another-one' }, async () => {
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
