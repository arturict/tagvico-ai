'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { startRuntime } = require('./fixtures/runtime');

let runtime;
let saveManualUpdate;
test.before(async () => {
  runtime = await startRuntime();
  ({ saveManualUpdate } = runtime.load('services/manualDocumentUpdate.js'));
});
test.after(() => runtime.close());

test('a person\'s choice replaces tags and correspondent, and fields left out stay', async () => {
  const { paperless } = runtime;
  const [old, kept] = ['Old', 'Kept'].map((name) => paperless.add('tags', { name }));
  const wrong = paperless.add('correspondents', { name: 'Wrong Ltd' });
  const right = paperless.add('correspondents', { name: 'Right Ltd' });
  const type = paperless.add('document_types', { name: 'Letter' });
  const { id } = paperless.addDocument({ title: 'Before', tags: [old.id, kept.id], correspondent: wrong.id, document_type: type.id });

  await saveManualUpdate({ documentId: id, title: 'After', tags: ['Kept', 'New'], correspondent: 'Right Ltd', ownerId: null });

  const saved = paperless.document(id);
  const added = [...paperless.store.tags.values()].find((tag) => tag.name === 'New');
  assert.equal(saved.title, 'After');
  assert.deepEqual([...saved.tags].sort(), [kept.id, added.id].sort());
  assert.equal(saved.correspondent, right.id);
  assert.equal(saved.document_type, type.id, 'a type that was not sent is not cleared');
  assert.equal(saved.owner, 1, 'an empty owner must not open the document to every user');
  assert.equal(await runtime.documents.isDocumentProcessed(id), true);

  await saveManualUpdate({ documentId: id, correspondent: '', documentType: '' });
  assert.equal(paperless.document(id).correspondent, null);
  assert.equal(paperless.document(id).document_type, null);
  assert.equal(paperless.document(id).tags.length, 2);
});

test('a tag called "2024" is a name, and an unknown tag id is an error instead of a lost tag', async () => {
  const { paperless } = runtime;
  const year = paperless.add('tags', { name: '2024' });
  const byId = paperless.add('tags', { name: 'By id' });
  const { id } = paperless.addDocument({ tags: [year.id] });

  await saveManualUpdate({ documentId: id, tags: ['2024', byId.id] });
  assert.deepEqual([...paperless.document(id).tags].sort(), [year.id, byId.id].sort());

  await assert.rejects(saveManualUpdate({ documentId: id, tags: ['2024', 99999] }), { status: 400, message: /no tag with the ID 99999/ });
  assert.equal(paperless.document(id).tags.length, 2);
});

test('a refused update is an error and the document does not count as processed', async () => {
  const { paperless } = runtime;
  const { id } = paperless.addDocument({ title: 'Locked' });
  paperless.fail('PATCH', 403);
  await assert.rejects(saveManualUpdate({ documentId: id, title: 'Changed' }), /Paperless did not accept the update/);
  assert.equal(await runtime.documents.isDocumentProcessed(id), false);
});
