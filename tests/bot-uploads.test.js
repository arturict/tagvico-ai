'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { startRuntime } = require('./fixtures/runtime');

const SURE = { title: 0.99, tags: 0.99, correspondent: 0.99, document_type: 0.99, custom_fields: 0.99 };
const CONTENT = 'Invoice from Example AG for the month of July.';
const ai = { generateText: async () => 'A short note.' };
let runtime;
let client;
let fileUpload;
let answer = {};

test.before(async () => {
  runtime = await startRuntime({ reply: () => answer });
  use({});
  const { TelegramPaperlessClient } = runtime.load('services/telegramPaperlessClient.js');
  client = new TelegramPaperlessClient(runtime.paperless.apiUrl, runtime.paperless.token);
  fileUpload = runtime.load('services/companionBotInternals.js').fileUpload;
});
test.after(() => runtime.close());

/** Saves settings the way the Settings page does. */
let saves = 0;
function use(settings) {
  const all = { TAGVICO_WRITE_MODE: 'automatic', IGNORE_TAGS: 'Private', ...settings };
  fs.writeFileSync(path.join(runtime.dataDirectory, '.env'), `${Object.entries(all).map(([key, value]) => `${key}=${value}`).join('\n')}\n${'#'.repeat(saves += 1)}\n`);
}
const waiting = async (id) => (await runtime.load('services/reviewService.js').listPendingSuggestions()).find((entry) => Number(entry.document_id) === id)?.proposed_metadata;

test('bot uploads keep the tags and the correspondent Paperless set, and uncertain fields wait', async () => {
  const { paperless } = runtime;
  const inbox = paperless.add('tags', { name: 'Inbox' });
  const invoice = paperless.add('tags', { name: 'Invoice' });
  const bank = paperless.add('correspondents', { name: 'Bank' });
  const { id } = paperless.addDocument({ title: 'scan_001', content: CONTENT, tags: [inbox.id], correspondent: bank.id });
  answer = { title: 'Example invoice', tags: ['invoice'], correspondent: 'Example AG', confidence: { ...SURE, title: 0.1 } };

  const message = await fileUpload(ai, client, id);

  assert.deepEqual(paperless.document(id).tags, [inbox.id, invoice.id]);
  assert.equal(paperless.document(id).title, 'scan_001');
  assert.equal(paperless.document(id).correspondent, bank.id);
  assert.equal(paperless.store.correspondents.size, 1, 'a correspondent nobody uses is not created');
  assert.match(message, /not sure about: title/);
  assert.equal((await waiting(id)).title, 'Example invoice');
});

test('bot uploads follow the "existing only" and switched-off field settings', async () => {
  const { paperless } = runtime;
  use({ RESTRICT_TO_EXISTING_TAGS: 'true', RESTRICT_TO_EXISTING_CORRESPONDENTS: '1', RESTRICT_TO_EXISTING_DOCUMENT_TYPES: 'yes', ACTIVATE_TITLE: 'no' });
  const counts = () => ['tags', 'correspondents', 'document_types'].map((name) => paperless.store[name].size);
  const known = counts();
  const { id } = paperless.addDocument({ title: 'scan_002', content: CONTENT });
  answer = { title: 'Changed', tags: ['Brand new', 'Invoice'], correspondent: 'Nobody', document_type: 'Nothing', confidence: SURE };

  await fileUpload(ai, client, id);

  assert.deepEqual(counts(), known);
  assert.equal(paperless.document(id).title, 'scan_002');
  assert.equal(paperless.document(id).tags.length, 1);
});

test('a bot upload and a scan never file the same document twice', async () => {
  use({});
  const { id } = runtime.paperless.addDocument({ title: 'scan_003', content: CONTENT });
  answer = { title: 'Filed', tags: ['Invoice'], correspondent: '', confidence: SURE };
  const before = runtime.ai.requests.length;
  await Promise.all([fileUpload(ai, client, id), fileUpload(ai, client, id), runtime.pipeline.runScan('manual')]);
  assert.equal(runtime.ai.requests.length, before + 1);
  assert.equal(await runtime.documents.isDocumentProcessed(id), true);
});

test('with "Review first" a bot upload waits in the queue, and an ignore tag keeps it away from the AI', async () => {
  use({ TAGVICO_WRITE_MODE: 'review' });
  const { paperless } = runtime;
  answer = { title: 'Suggested', tags: ['Unheard of'], correspondent: '', confidence: SURE };
  const { id } = paperless.addDocument({ title: 'scan_004', content: CONTENT });
  const changes = paperless.changes().length;
  assert.match(await fileUpload(ai, client, id), /review queue/);
  assert.equal((await waiting(id)).title, 'Suggested');

  const secret = paperless.add('tags', { name: 'private' });
  const asked = runtime.ai.requests.length;
  const excluded = paperless.addDocument({ title: 'scan_005', content: CONTENT, tags: [secret.id] });
  assert.match(await fileUpload(ai, client, excluded.id), /ignore tag/);
  assert.equal(runtime.ai.requests.length, asked);
  assert.equal(paperless.changes().length, changes);
});

test('an upload to another Paperless address is left as it is', async () => {
  use({});
  const { TelegramPaperlessClient } = runtime.load('services/telegramPaperlessClient.js');
  const elsewhere = new TelegramPaperlessClient('http://127.0.0.1:9/api', 'token');
  assert.match(await fileUpload(ai, elsewhere, 1), /not the one Tagvico uses/);
});

test('a question gets the most relevant documents, a plain list the newest', async () => {
  const { requests } = runtime.paperless;
  await client.searchDocuments('scan', 5);
  assert.doesNotMatch(requests.findLast((entry) => entry.path === '/api/documents/').search, /ordering/);
  await client.searchDocuments('', 5);
  assert.match(requests.findLast((entry) => entry.path === '/api/documents/').search, /ordering=-created/);
});
