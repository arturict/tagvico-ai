'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { startRuntime } = require('./fixtures/runtime');

const FIELDS = ['title', 'tags', 'correspondent', 'document_type', 'document_date', 'custom_fields'];
const scores = (value) => Object.fromEntries(FIELDS.map((field) => [field, value]));
let runtime;
let confidence;

test.before(async () => {
  runtime = await startRuntime({
    env: { TAGVICO_WRITE_MODE: 'automatic' },
    reply: () => ({
      title: 'New title', tags: ['Invoice'], correspondent: 'Sender', document_type: 'Invoice', document_date: '2026-02-02', confidence,
      custom_fields: { 0: { field_name: 'Amount', value: 'not a number' }, 1: { field_name: 'Note', value: ' paid ' } }
    })
  });
  const { paperless } = runtime;
  paperless.add('custom_fields', { id: 7, name: 'Amount', data_type: 'integer', extra_data: {} });
  paperless.add('custom_fields', { id: 8, name: 'Note', data_type: 'string', extra_data: {} });
  paperless.add('custom_fields', { id: 9, name: 'Kept', data_type: 'string', extra_data: {} });
});
test.after(() => runtime.close());

const scan = async (id, outcome = 'processed') => {
  runtime.paperless.addDocument({ id, title: 'Old title', content: 'Long enough to be analyzed.', custom_fields: [{ field: 9, value: 'kept' }] });
  assert.equal((await runtime.pipeline.runScan('manual'))[outcome], 1);
  const waiting = await runtime.load('services/reviewService.js').listPendingSuggestions();
  return { document: runtime.paperless.document(id), waiting: waiting.find((entry) => Number(entry.document_id) === id)?.proposed_metadata };
};

test('fields below the confidence threshold wait for a person, and nothing is created for them', async () => {
  confidence = scores(0.2);
  const { document, waiting } = await scan(1, 'stagedForReview');
  assert.equal(document.title, 'Old title');
  assert.deepEqual([document.tags, document.correspondent, document.document_type], [[], null, null]);
  assert.equal(document.created, '2026-01-15');
  assert.equal(waiting.created, '2026-02-02');
  for (const name of ['tags', 'correspondents', 'document_types']) assert.equal(runtime.paperless.store[name].size, 0, name);
  assert.deepEqual(waiting.tags, ['Invoice']);
  assert.equal(waiting.title, 'New title');
  assert.equal(waiting.correspondent, 'Sender');
});

test('confident fields are written, and only a value that does not fit its field waits', async () => {
  confidence = scores(0.9);
  const { document, waiting } = await scan(2);
  assert.equal(document.title, 'New title');
  assert.equal(document.tags.length, 1);
  assert.ok(document.correspondent && document.document_type);
  assert.deepEqual(document.custom_fields, [{ field: 8, value: 'paid' }, { field: 9, value: 'kept' }]);
  assert.deepEqual(Object.keys(waiting), ['unclear']);
  assert.match(waiting.unclear[0], /^Amount: not a number/);
});
