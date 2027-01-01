const test = require('node:test');
const assert = require('node:assert/strict');
const { startRuntime } = require('./fixtures/runtime');

const TEXT = 'Synthetic invoice text that is long enough to be analyzed.';
const filing = (extra = {}) => ({
  title: 'Synthetic invoice',
  correspondent: 'Synthetic Insurance',
  tags: ['Invoice'],
  document_type: 'Invoice',
  document_date: '2026-02-03',
  language: 'en',
  custom_fields: {},
  confidence: { title: 1, tags: 1, correspondent: 1, document_type: 1, document_date: 1, custom_fields: 1, owner: 1 },
  ...extra
});

let runtime;
let answer = filing;
test.before(async () => { runtime = await startRuntime({ reply: (request) => answer(request) }); });
test.after(() => runtime.close());

const setMode = (mode) => { process.env.TAGVICO_WRITE_MODE = mode; };
let nextId = 100;
/** A fresh Paperless with only the given documents. */
function givenDocuments(...records) {
  runtime.paperless.store.documents.clear();
  runtime.paperless.clearFaults();
  runtime.ai.clearFaults();
  runtime.ai.requests.length = 0;
  runtime.paperless.requests.length = 0;
  answer = filing;
  return records.map((record) => runtime.paperless.addDocument({ id: nextId += 1, content: TEXT, ...record }).id);
}
const patches = () => runtime.paperless.requests.filter((entry) => entry.method === 'PATCH');

test('Review first: a scan stages a suggestion and writes nothing to Paperless', async () => {
  setMode('review');
  const [id] = givenDocuments({ title: 'Scan 1' });
  const result = await runtime.pipeline.runScan('manual');
  assert.equal(result.stagedForReview, 1);
  assert.deepEqual(runtime.paperless.requests.filter((entry) => entry.method !== 'GET'), []);
  assert.equal(runtime.paperless.document(id).title, 'Scan 1');

  runtime.ai.requests.length = 0;
  const again = await runtime.pipeline.runScan('manual');
  assert.equal(again.skipped, 1, 'a waiting suggestion must not be paid for twice');
  assert.equal(runtime.ai.requests.length, 0);

  setMode('automatic');
  await runtime.pipeline.runScan('scheduler');
  assert.equal(patches().length, 0, 'switching to automatic must not write around a waiting review');
});

test('automatic: a scan keeps what the document already has and needs four requests per document', async () => {
  setMode('automatic');
  const kept = runtime.paperless.add('tags', { name: 'Kept' });
  const field = runtime.paperless.add('custom_fields', { name: 'Existing note', data_type: 'string', extra_data: {} });
  const [id] = givenDocuments({ title: 'Scan 2', tags: [kept.id], owner: 1, custom_fields: [{ field: field.id, value: 'keep me' }] });
  const result = await runtime.pipeline.runScan('manual');
  assert.equal(result.processed, 1);

  const document = runtime.paperless.document(id);
  assert.equal(document.title, 'Synthetic invoice');
  assert.equal(document.created, '2026-02-03');
  assert.ok(document.tags.includes(kept.id));
  assert.equal(document.tags.length, 2);
  assert.equal(document.owner, 1);
  assert.deepEqual(document.custom_fields, [{ field: field.id, value: 'keep me' }]);
  const perDocument = runtime.paperless.requests.filter((entry) => entry.path === `/api/documents/${id}/`);
  // For the AI, before names are created, and right before the change.
  assert.deepEqual(perDocument.map((entry) => entry.method), ['GET', 'GET', 'GET', 'PATCH']);
  assert.equal(await runtime.documents.isDocumentProcessed(id), true);
});

test('a change made in Paperless while the AI is working is kept', async () => {
  setMode('automatic');
  const added = runtime.paperless.add('tags', { name: 'Added meanwhile' });
  const [id] = givenDocuments({ title: 'Scan 3' });
  answer = () => {
    runtime.paperless.document(id).tags.push(added.id);
    return filing();
  };
  await runtime.pipeline.runScan('manual');
  assert.ok(runtime.paperless.document(id).tags.includes(added.id));
});

test('a rejected write is never recorded as processed', async () => {
  setMode('automatic');
  const [id] = givenDocuments({ title: 'Scan 4' });
  runtime.paperless.fail('PATCH /api/documents', 400, 10);
  const result = await runtime.pipeline.runScan('manual');
  assert.equal(result.failed, 1);
  assert.equal(await runtime.documents.isDocumentProcessed(id), false);
  const { rows } = await failedDocuments(id);
  assert.match(rows[0].last_error, /Paperless did not accept the update.*Injected failure/);
});

async function failedDocuments(id) {
  const page = await runtime.documents.getFailedDocumentsPage({ search: '', limit: 500 });
  return { rows: (page.rows || page.items || page).filter((row) => row.document_id === id) };
}

test('a refused API key stops the scan and marks no document as failed', async () => {
  setMode('review');
  const ids = givenDocuments({ title: 'A' }, { title: 'B' }, { title: 'C' });
  runtime.ai.fail(401, 'Incorrect API key provided', 50);
  const result = await runtime.pipeline.runScan('scheduler');
  assert.equal(result.stopped, true);
  assert.equal(result.failed, 1);
  assert.match(result.error, /refused the sign-in \(HTTP 401\)/);
  assert.equal(runtime.ai.requests.length, 1, 'no retry can fix a wrong key');
  for (const id of ids) assert.equal(await runtime.documents.isDocumentFailed(id), false);
  assert.equal(runtime.pipeline.scanControl.last.error, result.error);
  assert.equal((await runtime.documents.getCurrentProcessingStatus()).currentlyProcessing, null);

  runtime.ai.clearFaults();
  assert.equal((await runtime.pipeline.runScan('scheduler')).stagedForReview, 3, 'the next scan picks them up');
});

test('an unavailable provider stops the scan after three documents', async () => {
  setMode('review');
  givenDocuments(...Array.from({ length: 6 }, (_, index) => ({ title: `Down ${index}` })));
  runtime.ai.fail(503, 'Overloaded', 1000);
  const result = await runtime.pipeline.runScan('scheduler');
  assert.equal(result.stopped, true);
  assert.equal(result.eligible, 3);
});

test('an unusable answer fails one document and the scan goes on', async () => {
  setMode('review');
  const [last, first] = givenDocuments({ title: 'Good' }, { title: 'Bad' });
  answer = (request) => JSON.stringify(request).includes('unreadable') ? { nothing: true } : filing();
  runtime.paperless.document(first).content = 'unreadable text that is long enough';
  const result = await runtime.pipeline.runScan('manual');
  assert.equal(result.failed, 1);
  assert.equal(result.stagedForReview, 1);
  assert.equal(result.stopped, false);
  assert.equal(await runtime.documents.isDocumentFailed(first), true);
  assert.equal(await runtime.documents.isDocumentFailed(last), false);
});

test('a list page that cannot be read ends the scan instead of hiding documents', async () => {
  setMode('review');
  givenDocuments(...Array.from({ length: 120 }, (_, index) => ({ title: `Page ${index}` })));
  runtime.paperless.fail((method, url) => url.pathname === '/api/documents/' && url.searchParams.get('page') === '2', 500, 10);
  await assert.rejects(runtime.pipeline.runScan('manual'));
  assert.equal(runtime.ai.requests.length, 0);
  assert.equal(runtime.pipeline.scanControl.running, false);
});

test('an ignore tag that cannot be looked up ends the scan', async () => {
  setMode('review');
  givenDocuments({ title: 'Private' });
  runtime.config.ignoreTags = 'Private';
  runtime.load('services/paperlessService.js').clearTagCache();
  runtime.paperless.fail((method, url) => url.pathname === '/api/tags/', 500, 10);
  try {
    await assert.rejects(runtime.pipeline.runScan('manual'));
    assert.equal(runtime.ai.requests.length, 0);
  } finally {
    runtime.config.ignoreTags = '';
  }
});

test('a rescan request survives a Paperless error and ends when the document is gone', async () => {
  setMode('review');
  givenDocuments();
  await runtime.documents.requestRescan(9001);
  runtime.paperless.fail('GET /api/documents/9001/', 500, 10);
  await runtime.pipeline.runScan('manual');
  assert.equal((await runtime.documents.getPendingRescanRequests()).length, 1);
  runtime.paperless.clearFaults();
  await runtime.pipeline.runScan('manual');
  assert.equal((await runtime.documents.getPendingRescanRequests()).length, 0);
});

test('only one scan runs at a time and it stops between documents', async () => {
  setMode('review');
  givenDocuments({ title: 'One' }, { title: 'Two' }, { title: 'Three' });
  answer = () => { runtime.pipeline.scanControl.stopRequested = true; return filing(); };
  const running = runtime.pipeline.runScan('manual');
  assert.equal(await runtime.pipeline.runScan('scheduler'), null);
  const result = await running;
  assert.equal(result.stopped, true);
  assert.equal(result.stagedForReview, 1);
});

test('webhook documents keep their own prompt and are analyzed once', async () => {
  setMode('review');
  const [first, second] = givenDocuments({ title: 'First' }, { title: 'Second' });
  runtime.pipeline.enqueueWebhookDocument({ id: first, title: 'First' }, 'PROMPT-FOR-FIRST');
  runtime.pipeline.enqueueWebhookDocument({ id: second, title: 'Second' });
  runtime.pipeline.enqueueWebhookDocument({ id: second, title: 'Second' });
  await runtime.pipeline.webhookQueueIdle();
  assert.equal(runtime.ai.requests.length, 2);
  assert.match(JSON.stringify(runtime.ai.requests[0]), /PROMPT-FOR-FIRST/);
  assert.doesNotMatch(JSON.stringify(runtime.ai.requests[1]), /PROMPT-FOR-FIRST/);
  assert.match(JSON.stringify(runtime.ai.requests[1]), /Synthetic Insurance|Invoice/, 'names, not objects, reach the prompt');
  assert.doesNotMatch(JSON.stringify(runtime.ai.requests), /\[object Object\]/);
});

test('a webhook and a scan never write the same document twice', async () => {
  setMode('automatic');
  const [id] = givenDocuments({ title: 'Shared' });
  const scan = runtime.pipeline.runScan('manual');
  runtime.pipeline.enqueueWebhookDocument({ id, title: 'Shared' });
  await Promise.all([scan, runtime.pipeline.webhookQueueIdle()]);
  assert.equal(patches().length, 1);
  assert.equal(runtime.ai.requests.length, 1);
});

test('a failed webhook document shows up as failed', async () => {
  setMode('review');
  const [id] = givenDocuments({ title: 'Announced' });
  runtime.ai.fail(401, 'Incorrect API key provided', 50);
  runtime.pipeline.enqueueWebhookDocument({ id, title: 'Announced' });
  await runtime.pipeline.webhookQueueIdle();
  assert.equal(await runtime.documents.isDocumentFailed(id), true);
});

test('documents of another user and documents without text are not sent to the AI', async () => {
  setMode('review');
  const [readOnly, empty] = givenDocuments({ title: 'Read only', user_can_change: false }, { title: 'Empty', content: '' });
  const result = await runtime.pipeline.runScan('manual');
  assert.equal(runtime.ai.requests.length, 0);
  assert.equal(result.failed, 1);
  assert.equal(await runtime.documents.isDocumentFailed(empty), true);
  assert.equal(await runtime.documents.isDocumentFailed(readOnly), false);
});
