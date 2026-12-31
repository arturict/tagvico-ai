'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { startRuntime } = require('./fixtures/runtime');

let runtime;
let client;
let classify;
let answer = {};
const ai = {
  analyzeDocument: async () => ({ document: answer }),
  generateText: async () => 'A short note.'
};

test.before(async () => {
  runtime = await startRuntime();
  const { TelegramPaperlessClient } = runtime.load('services/telegramPaperlessClient.js');
  client = new TelegramPaperlessClient(runtime.paperless.apiUrl, runtime.paperless.token);
  classify = runtime.load('services/companionBotInternals.js').classifyPaperlessUpload;
});
test.after(() => runtime.close());

test('bot uploads keep the tags Paperless set, and uncertain fields stay as they were', async () => {
  const { paperless } = runtime;
  const inbox = paperless.add('tags', { name: 'Inbox' });
  const invoice = paperless.add('tags', { name: 'Invoice' });
  const { id } = paperless.addDocument({ title: 'scan_001', content: 'Invoice from Example AG', tags: [inbox.id] });
  answer = { title: 'Example invoice', tags: ['invoice'], correspondent: 'Example AG', held_for_review: ['title', 'correspondent'] };

  const result = await classify(ai, client, id);

  assert.deepEqual(paperless.document(id).tags, [inbox.id, invoice.id]);
  assert.equal(paperless.document(id).title, 'scan_001');
  assert.equal(paperless.document(id).correspondent, null);
  assert.equal(paperless.store.correspondents.size, 0, 'an uncertain correspondent is not created either');
  assert.match(result.message, /not sure about: title, correspondent/);
  assert.equal(result.complete, false);
});

test('bot uploads follow the "existing only" and switched-off field settings', async (t) => {
  const { paperless, config } = runtime;
  const before = { ...config, limitFunctions: { ...config.limitFunctions } };
  t.after(() => Object.assign(config, before));
  config.restrictToExistingTags = 'yes';
  config.restrictToExistingCorrespondents = 'yes';
  config.restrictToExistingDocumentTypes = 'yes';
  config.limitFunctions.activateTitle = 'no';
  const counts = () => ['tags', 'correspondents', 'document_types'].map((name) => paperless.store[name].size);
  const known = counts();
  const { id } = paperless.addDocument({ title: 'scan_002', content: 'text' });
  answer = { title: 'Changed', tags: ['Brand new', 'Invoice'], correspondent: 'Nobody', document_type: 'Nothing' };

  await classify(ai, client, id);

  assert.deepEqual(counts(), known);
  assert.equal(paperless.document(id).title, 'scan_002');
  assert.equal(paperless.document(id).tags.length, 1);
});

test('a bot upload and a scan never file the same document twice', async () => {
  const { fileUploadedDocument } = runtime.pipeline;
  const { id } = runtime.paperless.addDocument({ title: 'scan_003', content: 'text' });
  let running = 0;
  const file = async () => {
    running += 1;
    assert.equal(running, 1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    running -= 1;
    return { title: 'Filed', complete: true };
  };
  const results = await Promise.all([fileUploadedDocument(id, file), fileUploadedDocument(id, file)]);
  assert.deepEqual(results.map(Boolean), [true, false]);
  assert.equal(await runtime.documents.isDocumentProcessed(id), true);
});

test('a question gets the most relevant documents, a plain list the newest', async () => {
  const { requests } = runtime.paperless;
  await client.searchDocuments('scan', 5);
  assert.doesNotMatch(requests.findLast((entry) => entry.path === '/api/documents/').search, /ordering/);
  await client.searchDocuments('', 5);
  assert.match(requests.findLast((entry) => entry.path === '/api/documents/').search, /ordering=-created/);
});
