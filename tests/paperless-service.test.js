const test = require('node:test');
const assert = require('node:assert/strict');
const util = require('node:util');
const { startRuntime } = require('./fixtures/runtime');

let runtime;
let paperless;
let service;
test.before(async () => {
  runtime = await startRuntime();
  paperless = runtime.paperless;
  service = runtime.load('services/paperlessService.js');
});
test.after(() => runtime.close());
test.beforeEach(() => { paperless.clearFaults(); paperless.requests.length = 0; });

test('a short outage is bridged, a refused request is not repeated', async () => {
  const { id } = paperless.addDocument({ title: 'Retry' });
  paperless.fail('GET /api/documents', 503, 2);
  assert.equal((await service.getDocument(id)).title, 'Retry');
  assert.equal(paperless.requests.length, 3);

  paperless.requests.length = 0;
  paperless.fail('GET /api/documents', 0, 1);
  assert.equal((await service.getDocument(id)).title, 'Retry', 'a dropped connection is tried again');

  paperless.requests.length = 0;
  await assert.rejects(service.getDocument(999_999));
  assert.equal(paperless.requests.length, 1);
});

test('a tag is looked up before it is created again when the answer was lost', async () => {
  const posts = () => paperless.requests.filter((entry) => entry.method === 'POST').length;
  paperless.fail('POST /api/tags', 502, 1, {}, { applied: true });
  const tag = await service.createTagSafely('Only once');
  assert.equal(paperless.store.tags.get(tag.id).name, 'Only once');
  assert.equal(posts(), 1);
  // Here it never arrived.
  paperless.fail('POST /api/tags', 502, 1);
  assert.equal((await service.createTagSafely('Second try')).name, 'Second try');
  assert.equal(posts(), 3);
});

test('a printed Paperless error does not contain the API token', async () => {
  const error = await service.getDocument(999_999).catch((reason) => reason);
  assert.equal(error.response.status, 404);
  assert.ok(!util.inspect(error, { depth: 8 }).includes(paperless.token));
});

test('names beyond the first page and names inside other names are found', async () => {
  for (let index = 0; index < 60; index += 1) paperless.add('correspondents', { name: `Bank ${index}` });
  const bank = paperless.add('correspondents', { name: 'ZZ Bank' });
  const before = paperless.store.correspondents.size;
  assert.equal((await service.getOrCreateCorrespondent('zz bank')).id, bank.id);
  assert.equal((await service.getOrCreateCorrespondent('Bank')).name, 'Bank');
  assert.equal(paperless.store.correspondents.size, before + 1);
  assert.equal((await service.listCorrespondentsNames()).length, before + 1);
});

test('a type created by somebody else in the meantime is used', async () => {
  const type = paperless.add('document_types', { name: 'Policy' });
  assert.equal((await service.createNamed('/document_types/', { name: 'policy' })).id, type.id);
});

test('an unreadable date keeps the date of the document', async () => {
  const { id } = paperless.addDocument({ created: '2025-05-05' });
  await service.changeDocument(id, () => service.writable({ title: 'New', created: 'sometime in spring' }));
  assert.equal(paperless.document(id).created, '2025-05-05');
  assert.equal(paperless.document(id).title, 'New');
  await service.changeDocument(id, () => service.writable({ created: '24.12.2025' }));
  assert.equal(paperless.document(id).created, '2025-12-24');
});

test('custom fields: new values are converted and existing ones survive', async () => {
  const amount = paperless.add('custom_fields', { name: 'Amount', data_type: 'monetary', extra_data: {} });
  const kind = paperless.add('custom_fields', { name: 'Kind', data_type: 'select', extra_data: { select_options: [{ id: 'x1', label: 'Private' }] } });
  const note = paperless.add('custom_fields', { name: 'Note', data_type: 'string', extra_data: {} });
  const existing = [{ field: note.id, value: 'written by hand' }];
  const { id } = paperless.addDocument({ custom_fields: existing });
  const customFields = runtime.load('services/customFieldsService.js');
  customFields.invalidate();
  const values = await customFields.convertSuggestions({
    0: { field_name: 'amount', value: "CHF 1'200.50" },
    1: { field_name: 'Kind', value: 'private' },
    2: { field_name: 'Note', value: '' },
    3: { field_name: 'Unknown', value: 'x' }
  }, (name) => service.findExistingCustomField(name));
  await service.changeDocument(id, (current) => ({ custom_fields: customFields.mergeValues(values, current.custom_fields) }));
  assert.deepEqual(paperless.document(id).custom_fields, [
    { field: amount.id, value: 'CHF1200.50' }, { field: kind.id, value: 'x1' }, { field: note.id, value: 'written by hand' }
  ]);
});

test('a document that cannot be read is not changed', async () => {
  const { id } = paperless.addDocument({ custom_fields: [{ field: 1, value: 'x' }] });
  paperless.fail('GET /api/documents', 500, 5);
  await assert.rejects(service.changeDocument(id, () => ({ custom_fields: [] })));
  assert.deepEqual(paperless.changes(), []);
});

test('counting documents does not download their text', async () => {
  paperless.requests.length = 0;
  assert.equal(await service.getDocumentCount(), paperless.store.documents.size);
  assert.match(paperless.requests[0].search, /page_size=1&fields=id/);
});
