'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');

const service = (name) => path.join(__dirname, '../dist/services', name);

function loadBuilder(t) {
  const calls = { owners: 0 };
  const stubs = {
    'paperlessService.js': {
      getOrCreateDocumentType: async () => ({ id: 31 }),
      getOrCreateCorrespondent: async () => ({ id: 41 }),
      getExistingCustomFields: async () => [{ field: 9, value: 'kept' }],
      findExistingCustomField: async (name) => ({ id: name === 'Amount' ? 7 : 8, name }),
      getUsers: async () => { calls.owners += 1; return []; }
    },
    'controlledTaggingService.js': { processSuggestions: async () => ({ tagIds: [21], errors: [] }) },
    'ownerProfileService.js': { findOwnerMatch: () => ({ id: 51, username: 'member', matched: [] }) }
  };
  const customFields = require(service('customFieldsService.js'));
  const listFields = customFields.listFields;
  customFields.listFields = async () => [{ id: 7, name: 'Amount', type: 'integer' }, { id: 8, name: 'Note', type: 'string' }];
  const previous = new Map();
  const builderPath = require.resolve(service('documentUpdateService.js'));
  for (const [name, exports] of Object.entries(stubs)) {
    const id = require.resolve(service(name));
    previous.set(id, require.cache[id]);
    require.cache[id] = { id, filename: id, loaded: true, exports };
  }
  delete require.cache[builderPath];
  t.after(() => {
    customFields.listFields = listFields;
    delete require.cache[builderPath];
    for (const [id, module] of previous) {
      if (module) require.cache[id] = module; else delete require.cache[id];
    }
  });
  return { calls, buildUpdateData: require(builderPath).buildUpdateData };
}

const source = { id: 5, title: 'Old title', created: '2026-01-01' };
const analysis = (held) => ({
  document: {
    held_for_review: held,
    title: 'New title',
    tags: ['Invoice'],
    correspondent: 'Sender',
    document_type: 'Invoice',
    document_date: '2026-02-02',
    custom_fields: { 0: { field_name: 'Amount', value: 'not a number' }, 1: { field_name: 'Note', value: ' paid ' } }
  }
});

test('fields below the confidence threshold are never written', async (t) => {
  const { buildUpdateData, calls } = loadBuilder(t);
  const update = await buildUpdateData(
    analysis(['title', 'tags', 'correspondent', 'document_type', 'custom_fields', 'owner']),
    source
  );
  assert.deepEqual(update, { created: '2026-02-02' });
  assert.equal(calls.owners, 0);
});

test('confident fields are written and custom fields must match their declared type', async (t) => {
  const { buildUpdateData } = loadBuilder(t);
  assert.deepEqual(await buildUpdateData(analysis([]), source), {
    tags: [21],
    title: 'New title',
    created: '2026-02-02',
    document_type: 31,
    custom_fields: [{ field: 8, value: 'paid' }, { field: 9, value: 'kept' }],
    correspondent: 41,
    owner: 51
  });
});
