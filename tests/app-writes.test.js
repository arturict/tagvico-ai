'use strict';

// What the app sends to Paperless, seen from its public routes: only what
// somebody or something changed, never twice, and never a guess.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp } = require('./fixtures/app');

const SURE = { title: 0.99, correspondent: 0.99, tags: 0.99, document_type: 0.99, document_date: 0.99, custom_fields: 0.99 };
const CONTENT = 'Synthetic invoice text that is long enough to be analyzed.';
const state = { answer: {}, during: null };
const answer = (fields = {}) => {
  state.answer = { title: 'New title', tags: ['Invoice'], correspondent: 'City Power', document_type: 'Invoice', document_date: '2026-02-03', language: 'en', custom_fields: {}, confidence: SURE, ...fields };
};
let app;
let paperless;

test.before(async () => {
  app = await startApp({
    settings: { TAGVICO_WRITE_MODE: 'automatic', IGNORE_TAGS: 'Private' },
    reply: async () => { await state.during?.(); return state.answer; }
  });
  paperless = app.paperless;
});
test.after(() => app?.close());

test.beforeEach(async () => {
  await app.api('/api/settings/clear-tag-cache', {});
  for (const entries of Object.values(paperless.store)) entries.clear();
  paperless.add('users', { id: 1, username: 'tagvico' });
  paperless.add('custom_fields', { id: 5, name: 'Total', data_type: 'monetary', extra_data: {} });
  paperless.clearFaults();
  paperless.requests.length = 0;
  app.ai.requests.length = 0;
  state.during = null;
  answer();
  app.database((db) => {
    for (const table of ['processed_documents', 'history_documents', 'original_documents', 'processing_status', 'failed_documents', 'review_suggestions']) db.exec(`DELETE FROM ${table}`);
  });
});

/** Saves settings and waits until both processes use them. */
async function use(settings) {
  app.saveSettings(settings);
  await new Promise((resolve) => setTimeout(resolve, 2_300));
}
const scan = async () => (await app.api('/api/scan/now', {})).json;
const patches = (id = 1) => paperless.requests.filter(({ method, path }) => method === 'PATCH' && path === `/api/documents/${id}/`).map(({ body }) => body);
const suggestions = async () => (await app.api('/api/review-queue')).json.suggestions;

test('a change whose answer got lost is not sent again over somebody else\'s edit', async () => {
  paperless.addDocument({ id: 1, title: 'Old', content: CONTENT });
  let edited = false;
  paperless.fail((method, url) => {
    if (method !== 'PATCH' || !url.pathname.includes('/documents/')) return false;
    if (!edited) {
      // Tagvico's change arrives, and then somebody edits the title.
      edited = true;
      queueMicrotask(() => setImmediate(() => { paperless.document(1).title = 'Edited by hand'; }));
    }
    return true;
  }, 503, 1, {}, { applied: true });
  await scan();
  const titles = patches().map((body) => body.title).filter(Boolean);
  assert.equal(edited, true);
  // Reading showed another title, so the next attempt starts from there.
  assert.ok(titles.length <= 2, JSON.stringify(titles));
  const reads = paperless.requests.filter(({ path }) => path === '/api/documents/1/').map(({ method }) => method);
  assert.ok(!reads.join(' ').includes('PATCH PATCH'), 'the document is read before anything is sent again');
});

test('a confirmed approval stays applied when Paperless fails right after it', async () => {
  await use({ TAGVICO_WRITE_MODE: 'review' });
  try {
    paperless.addDocument({ id: 1, title: 'Old', content: CONTENT });
    assert.equal((await scan()).stagedForReview, 1);
    const [suggestion] = await suggestions();
    let written = false;
    paperless.fail((method, url) => {
      if (method === 'PATCH') { written = true; return false; }
      return written && url.pathname === '/api/documents/1/';
    }, 503, 10);
    const applied = await app.api(`/review/${suggestion.id}/apply`, {});
    assert.equal(applied.status, 200, JSON.stringify(applied.json));
    assert.equal(patches().length, 1);
    paperless.clearFaults();
    assert.deepEqual(await suggestions(), []);
    assert.equal((await app.api(`/review/${suggestion.id}/apply`, {})).status, 409);
    assert.equal(patches().length, 1);
  } finally {
    await use({ TAGVICO_WRITE_MODE: 'automatic' });
  }
});

test('the manual page sends only the field somebody changed', async () => {
  paperless.add('tags', { id: 3, name: 'Tax' });
  paperless.add('correspondents', { id: 4, name: 'City Power' });
  paperless.addDocument({ id: 1, title: 'Old', content: CONTENT, tags: [3], correspondent: 4 });
  const { json: preview } = await app.call('/api/manual/preview/1');
  const saved = await app.call('/api/manual/update-document', { documentId: 1, title: 'Better title', connection: preview.connection });
  assert.equal(saved.status, 200, saved.text);
  assert.deepEqual(patches(), [{ title: 'Better title' }]);
  assert.deepEqual(paperless.document(1).tags, [3]);
  assert.equal(paperless.document(1).correspondent, 4);
});

test('the manual page still clears a field when somebody empties it', async () => {
  paperless.add('correspondents', { id: 4, name: 'City Power' });
  paperless.addDocument({ id: 1, title: 'Old', correspondent: 4 });
  assert.equal((await app.call('/api/manual/update-document', { documentId: 1, correspondent: '' })).status, 200);
  assert.deepEqual(patches(), [{ correspondent: null }]);
});

test('a preview is refused when a tag or correspondent name cannot be read', async () => {
  paperless.add('tags', { id: 3, name: 'Tax' });
  paperless.add('correspondents', { id: 4, name: 'City Power' });
  paperless.addDocument({ id: 1, title: 'Old', tags: [3], correspondent: 4 });
  for (const collection of ['/tags/', '/correspondents/']) {
    paperless.fail(`GET /api${collection}`, 500, 5);
    const { status, json } = await app.call('/api/manual/preview/1');
    assert.equal(status, 502, collection);
    assert.ok(json.error);
    paperless.clearFaults();
  }
});

test('a manual save for a document of another Paperless is refused', async () => {
  paperless.addDocument({ id: 1, title: 'Old' });
  const { status } = await app.call('/api/manual/update-document', { documentId: 1, title: 'New', connection: 'of-another-one' });
  assert.equal(status, 409);
  assert.deepEqual(paperless.changes(), []);
});

test('no way into the app touches a document with an ignore tag', async () => {
  paperless.add('tags', { id: 9, name: 'private' });
  paperless.addDocument({ id: 1, title: 'Diary', content: CONTENT, tags: [9] });
  assert.equal((await app.api('/api/webhook/document', { document_id: 1 })).status, 202);
  await app.until(() => app.log().includes('Document 1 is left alone') || app.ai.requests.length, 'the webhook to finish');
  assert.equal(app.ai.requests.length, 0);
  assert.equal((await scan()).visible, 0);
  const manual = await app.call('/api/manual/analyze', { id: 1, content: CONTENT });
  assert.equal(manual.status, 409, manual.text);
  assert.match(manual.json.error, /ignore tag/);
  assert.equal(app.ai.requests.length, 0);
  assert.deepEqual(paperless.changes(), []);
});

test('an ignore tag added while a suggestion waits stops the approval', async () => {
  await use({ TAGVICO_WRITE_MODE: 'review' });
  try {
    paperless.add('tags', { id: 9, name: 'Private' });
    paperless.addDocument({ id: 1, title: 'Diary', content: CONTENT });
    assert.equal((await scan()).stagedForReview, 1);
    paperless.document(1).tags = [9];
    const [suggestion] = await suggestions();
    const { status, json } = await app.api(`/review/${suggestion.id}/apply`, {});
    assert.equal(status, 409, JSON.stringify(json));
    assert.deepEqual(paperless.changes(), []);
  } finally {
    await use({ TAGVICO_WRITE_MODE: 'automatic' });
  }
});

test('local records are removed only after Paperless confirmed each deletion', async () => {
  for (const id of [1, 2, 3]) paperless.addDocument({ id, title: `Document ${id}`, content: CONTENT });
  assert.equal((await scan()).processed, 3);
  paperless.store.documents.delete(3);
  const tracked = () => app.database((db) => db.prepare('SELECT document_id FROM processed_documents ORDER BY document_id').pluck().all());

  // The list hides document 2, but the document itself is still there.
  const hidden = paperless.document(2);
  Object.defineProperty(paperless.store.documents, 'values', { configurable: true, value: function values() { return [...Map.prototype.values.call(this)].filter((entry) => entry !== hidden)[Symbol.iterator](); } });
  const { status, json } = await app.api('/api/reconciliation/run', {});
  delete paperless.store.documents.values;
  assert.equal(status, 200);
  assert.deepEqual(json, { removed: 1, documentIds: [3] });
  assert.deepEqual(tracked(), [1, 2]);

  // An empty archive is more likely a lost permission.
  const all = [...paperless.store.documents];
  paperless.store.documents.clear();
  assert.equal((await app.api('/api/reconciliation/run', {})).status, 502);
  assert.deepEqual(tracked(), [1, 2]);
  for (const [id, document] of all) paperless.store.documents.set(id, document);

  paperless.fail('GET /api/documents/', 500, 5);
  assert.equal((await app.api('/api/reconciliation/run', {})).status, 502);
  assert.deepEqual(tracked(), [1, 2]);
});

test('ambiguous amounts and dates wait for a person and replace nothing', async () => {
  for (const [index, [amount, date]] of [['10 to 20', '03.13.2026'], ['USD 10 EUR 20', '2026-01-01 to 2026-02-01'], ['1.234', '03/04/2026']].entries()) {
    const id = index + 1;
    paperless.addDocument({ id, title: 'Old', content: CONTENT, created: '2020-05-05', custom_fields: [{ field: 5, value: '100.00' }] });
    answer({ document_date: date, custom_fields: { 0: { field_name: 'Total', value: amount } } });
    assert.equal((await scan()).processed, 1, amount);
    const document = paperless.document(id);
    assert.deepEqual(document.custom_fields, [{ field: 5, value: '100.00' }], amount);
    assert.equal(document.created, '2020-05-05', date);
    assert.equal(document.title, 'New title');
    const waiting = (await suggestions()).find((entry) => entry.document_id === id);
    assert.match(JSON.stringify(waiting.proposed_metadata.unclear), new RegExp(amount));
    assert.ok(JSON.stringify(waiting.proposed_metadata.unclear).includes(date));
  }
});

test('an answer without any confidence is not written without asking', async () => {
  await use({ AI_PROVIDER: 'ollama' });
  try {
    paperless.addDocument({ id: 1, title: 'Old', content: CONTENT });
    answer({ confidence: undefined });
    await scan();
    assert.deepEqual(patches(), []);
    const [suggestion] = await suggestions();
    assert.equal(suggestion.proposed_metadata.title, 'New title');
  } finally {
    await use({ AI_PROVIDER: 'compatible' });
  }
});

test('"existing only" and the marker tag work however the switch is written', async () => {
  try {
    for (const [index, on] of ['true', '1', 'yes', 'on'].entries()) {
      await use({ RESTRICT_TO_EXISTING_TAGS: on, RESTRICT_TO_EXISTING_CORRESPONDENTS: on, RESTRICT_TO_EXISTING_DOCUMENT_TYPES: on, ADD_AI_PROCESSED_TAG: on });
      paperless.addDocument({ id: index + 1, title: 'Old', content: CONTENT });
      assert.equal((await scan()).processed, 1, on);
      assert.deepEqual([...paperless.store.tags.values()].map(({ name }) => name), ['ai-processed'], on);
      assert.equal(paperless.store.correspondents.size, 0, on);
      assert.equal(paperless.store.document_types.size, 0, on);
      paperless.store.tags.clear();
      await app.api('/api/settings/clear-tag-cache', {});
    }
  } finally {
    await use({ RESTRICT_TO_EXISTING_TAGS: 'no', RESTRICT_TO_EXISTING_CORRESPONDENTS: 'no', RESTRICT_TO_EXISTING_DOCUMENT_TYPES: 'no', ADD_AI_PROCESSED_TAG: 'no' });
  }
});
