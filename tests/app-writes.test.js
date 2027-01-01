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
    for (const table of ['processed_documents', 'history_documents', 'original_documents', 'processing_status', 'failed_documents', 'review_suggestions', 'rescan_requests']) db.exec(`DELETE FROM ${table}`);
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

/** Runs `edit` right before the first request that `when` matches is answered, as if a person was quicker. */
function meanwhile(when, edit) {
  let done = false;
  paperless.fail((method, url) => {
    if (!done && when(method, url.pathname)) { done = true; edit(); }
    return false;
  }, 500);
}
let edits = 0;
/** What a person changes in Paperless. */
const byHand = (fields, id = 1) => Object.assign(paperless.document(id), fields, { modified: `2026-05-05T10:00:0${edits += 1}Z` });
const isDocument = (path) => path === '/api/documents/1/';
const MONEY = { custom_fields: { 0: { field_name: 'Total', value: 'CHF 12.50' } } };

test('a change whose answer got lost never replaces what somebody entered since', async () => {
  for (const applied of [true, false]) {
    app.database((db) => { for (const table of ['processed_documents', 'review_suggestions']) db.exec(`DELETE FROM ${table}`); });
    paperless.clearFaults();
    paperless.requests.length = 0;
    paperless.addDocument({ id: 1, title: 'Old', content: CONTENT, custom_fields: [{ field: 5, value: '1.00' }] });
    answer(MONEY);
    meanwhile((method, path) => method === 'GET' && isDocument(path) && patches().length > 0, () => byHand({ title: 'Edited by hand', custom_fields: [{ field: 5, value: 'CHF99.00' }] }));
    paperless.fail('PATCH /api/documents/1/', 503, 1, {}, { applied });
    const result = await scan();
    const document = paperless.document(1);
    assert.equal(document.title, 'Edited by hand', `applied: ${applied}`);
    assert.deepEqual(document.custom_fields, [{ field: 5, value: 'CHF99.00' }], `applied: ${applied}`);
    assert.equal(patches().length, 1, 'nothing is sent a second time');
    assert.deepEqual([result.processed, result.stagedForReview], [0, 1]);
    const [suggestion] = await suggestions();
    assert.equal(suggestion.proposed_metadata.title, 'New title', 'a person can still choose it');
  }
});

test('a change that certainly did not arrive is made in the next attempt', async () => {
  paperless.addDocument({ id: 1, title: 'Old', content: CONTENT });
  paperless.fail('PATCH /api/documents/1/', 503, 1);
  assert.equal((await scan()).processed, 1);
  assert.equal(paperless.document(1).title, 'New title');
});

test('what a person does while names are created stays', async () => {
  paperless.add('tags', { id: 3, name: 'Tax' });
  paperless.addDocument({ id: 1, title: 'Old', content: CONTENT, custom_fields: [{ field: 5, value: '1.00' }] });
  answer(MONEY);
  meanwhile((method, path) => method === 'POST' && path === '/api/correspondents/', () => {
    paperless.add('correspondents', { id: 44, name: 'Chosen by hand' });
    byHand({ title: 'Edited by hand', tags: [3], correspondent: 44, custom_fields: [{ field: 5, value: 'CHF99.00' }] });
  });
  await scan();
  const document = paperless.document(1);
  assert.equal(document.title, 'Edited by hand');
  assert.ok(document.tags.includes(3));
  assert.equal(document.correspondent, 44);
  assert.deepEqual(document.custom_fields, [{ field: 5, value: 'CHF99.00' }]);
  assert.equal(document.created, '2026-02-03', 'the rest is written');
  const [suggestion] = await suggestions();
  assert.equal(suggestion.proposed_metadata.title, 'New title');
});

test('an ignore tag or a lost permission while names are created stops the write', async () => {
  for (const change of [{ tags: [9] }, { user_can_change: false }]) {
    paperless.store.correspondents.clear();
    paperless.store.tags.clear();
    await app.api('/api/settings/clear-tag-cache', {});
    paperless.add('tags', { id: 9, name: 'Private' });
    paperless.addDocument({ id: 1, title: 'Old', content: CONTENT });
    meanwhile((method, path) => method === 'POST' && path === '/api/correspondents/', () => byHand(change));
    assert.equal((await scan()).processed, 0, JSON.stringify(change));
    assert.deepEqual(patches(), [], JSON.stringify(change));
    app.database((db) => { for (const table of ['failed_documents', 'review_suggestions', 'rescan_requests']) db.exec(`DELETE FROM ${table}`); });
  }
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

/** Every way in, one after the other, for document 1. Returns nothing when all of them left it alone. */
async function assertLeftAlone(reason) {
  const left = app.log().split('Document 1 is left alone').length;
  assert.equal((await app.api('/api/webhook/document', { document_id: 1 })).status, 202);
  await app.until(() => app.log().split('Document 1 is left alone').length > left || app.ai.requests.length, 'the webhook to finish');
  assert.equal((await scan()).visible, 0);
  const manual = await app.call('/api/manual/analyze', { id: 1, content: CONTENT });
  assert.equal(manual.status, 409, manual.text);
  assert.match(manual.json.error, reason);
  assert.equal(app.ai.requests.length, 0);
  assert.deepEqual(paperless.changes(), []);
}

test('an ignore tag counts for every owner who has a tag with that name', async () => {
  // Paperless allows the same name once per owner. The first match is not the one of this document.
  paperless.add('tags', { id: 60, name: 'Private', owner: 1 });
  for (let owner = 2; owner < 140; owner += 1) paperless.add('tags', { id: 100 + owner, name: 'Private', owner });
  paperless.add('tags', { id: 61, name: 'PRIVATE', owner: 200 });
  for (const id of [61, 239]) {
    paperless.addDocument({ id: 1, title: 'Diary', content: CONTENT, tags: [id] });
    paperless.requests.length = 0;
    await assertLeftAlone(/has an ignore tag/);
  }
});

test('a document with a tag Tagvico cannot see is left alone, because it may be an ignore tag', async () => {
  paperless.add('tags', { id: 3, name: 'Tax' });
  paperless.add('tags', { id: 61, name: 'Private', hidden: true });
  paperless.addDocument({ id: 1, title: 'Diary', content: CONTENT, tags: [3, 61] });
  await assertLeftAlone(/cannot see every tag/);
  assert.match(app.log(), /cannot see all of their tags/);
  // Without ignore tags there is nothing to find out.
  await use({ IGNORE_TAGS: '' });
  try { assert.equal((await scan()).processed, 1); } finally { await use({ IGNORE_TAGS: 'Private' }); }
});

test('an ignore tag set while its document is about to be changed stops the change', async () => {
  paperless.add('tags', { id: 3, name: 'Tax' });
  paperless.add('tags', { id: 9, name: 'Private' });
  paperless.addDocument({ id: 1, title: 'Diary', content: CONTENT, tags: [3] });
  state.during = () => {
    // The first lookup of the tags after the AI answered.
    meanwhile((method, path) => method === 'GET' && path === '/api/tags/', () => { paperless.document(1).tags = [3, 9]; });
  };
  await scan();
  assert.equal(paperless.document(1).title, 'Diary');
  assert.deepEqual(patches(), []);
});

test('a scan finds the documents of every trigger tag with that name', async () => {
  await use({ PROCESS_PREDEFINED_DOCUMENTS: 'yes', TAGS: 'Inbox' });
  try {
    paperless.add('tags', { id: 20, name: 'Inbox', owner: 1 });
    paperless.add('tags', { id: 21, name: 'inbox', owner: 2 });
    paperless.addDocument({ id: 1, title: 'First', content: CONTENT, tags: [20] });
    paperless.addDocument({ id: 2, title: 'Second', content: CONTENT, tags: [21] });
    paperless.addDocument({ id: 3, title: 'Third', content: CONTENT });
    assert.equal((await scan()).visible, 2);
  } finally {
    await use({ PROCESS_PREDEFINED_DOCUMENTS: 'no', TAGS: '' });
  }
});

test('of several entries with one name the shared one is used, however Paperless sorts them', async () => {
  for (const collection of ['tags', 'correspondents', 'document_types']) {
    const name = { tags: 'Invoice', correspondents: 'City Power', document_types: 'Invoice' }[collection];
    paperless.add(collection, { id: 30, name, owner: 2 });
    paperless.add(collection, { id: 31, name, owner: null });
    paperless.add(collection, { id: 32, name, owner: 3 });
  }
  paperless.addDocument({ id: 1, title: 'Old', content: CONTENT });
  assert.equal((await scan()).processed, 1);
  const { tags, correspondent, document_type } = paperless.document(1);
  assert.deepEqual([tags, correspondent, document_type], [[31], 31, 31]);
});

test('a tag renamed to an ignore tag counts at once', async () => {
  paperless.add('tags', { id: 9, name: 'Family' });
  paperless.addDocument({ id: 2, title: 'First', content: CONTENT });
  assert.equal((await scan()).processed, 1, 'the names are known now');
  paperless.addDocument({ id: 1, title: 'Diary', content: CONTENT, tags: [9] });
  paperless.store.tags.get(9).name = 'Private';
  app.ai.requests.length = 0;
  paperless.requests.length = 0;
  assert.equal((await app.call('/api/manual/analyze', { id: 1, content: CONTENT })).status, 409);
  const left = app.log().split('Document 1 is left alone').length;
  assert.equal((await app.api('/api/webhook/document', { document_id: 1 })).status, 202);
  await app.until(() => app.log().split('Document 1 is left alone').length > left || app.ai.requests.length, 'the webhook to finish');
  await scan();
  assert.equal(app.ai.requests.length, 0);
  assert.deepEqual(paperless.changes(), []);
});

test('the chat neither reads nor changes a document with an ignore tag', async () => {
  paperless.add('tags', { id: 9, name: 'Private' });
  paperless.addDocument({ id: 1, title: 'Diary', content: 'secret-diary-entry about the invoice', tags: [9] });
  paperless.addDocument({ id: 2, title: 'Power bill', content: 'open-power-bill invoice text' });
  const steps = [{ call: 'search_documents', input: { query: 'invoice' } }, { call: 'get_document', input: { documentId: 1 } }, { call: 'get_document', input: { documentId: 2 } }];
  state.during = () => { state.answer = steps.shift() || 'Done.'; };
  const { json: { sessionId } } = await app.call('/api/companion');
  const { status, text } = await app.call('/api/companion', { sessionId, messages: [{ id: '1', role: 'user', parts: [{ type: 'text', text: 'Which invoices do I have?' }] }] });
  assert.equal(status, 200, text);
  const sent = JSON.stringify(app.ai.requests);
  assert.ok(app.ai.requests.length >= 4, `${app.ai.requests.length} requests`);
  assert.doesNotMatch(sent, /secret-diary-entry|Diary/);
  assert.match(sent, /open-power-bill/);

  app.database((db) => db.prepare("INSERT INTO agent_approvals (id, household_id, action_type, payload_json) VALUES ('excluded', (SELECT id FROM households), 'paperless.patch', ?)")
    .run(JSON.stringify({ documentId: 1, patch: { title: 'Renamed by the assistant' } })));
  const approved = await app.call('/api/approvals/excluded', { decision: 'approved' });
  assert.ok(approved.status >= 400, approved.text);
  assert.match(approved.text, /ignore tag/);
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

test('only a known currency next to an amount counts', async () => {
  for (const [index, [text, stored]] of [['125 kWh', null], ['10 net', null], ['12.50 abc', null], ['usd 12.34', 'USD12.34'], ['12.34 €', 'EUR12.34'], ['Fr. 1\'200.50', 'CHF1200.50'], ['12.34', '12.34']].entries()) {
    const id = index + 1;
    paperless.addDocument({ id, title: 'Old', content: CONTENT });
    answer({ custom_fields: { 0: { field_name: 'Total', value: text } } });
    await scan();
    assert.deepEqual(paperless.document(id).custom_fields, stored ? [{ field: 5, value: stored }] : [], text);
    const waiting = (await suggestions()).find((entry) => entry.document_id === id);
    assert.equal(Boolean(waiting), !stored, text);
    if (!stored) assert.ok(JSON.stringify(waiting.proposed_metadata.unclear).includes(text));
  }
});

test('an answer without any confidence waits for a person, however the model leaves it out', async () => {
  const zero = Object.fromEntries(Object.keys(SURE).map((field) => [field, 0]));
  try {
    for (const provider of ['ollama', 'compatible']) {
      await use({ AI_PROVIDER: provider });
      for (const [index, confidence] of [undefined, null, {}, zero].entries()) {
        const id = index + 1;
        paperless.addDocument({ id, title: 'Old', content: CONTENT, created: '2020-05-05' });
        answer({ confidence });
        const result = await scan();
        const label = `${provider} ${JSON.stringify(confidence)}`;
        assert.deepEqual([result.processed, result.stagedForReview], [0, 1], label);
        assert.deepEqual(patches(id), [], label);
        assert.equal(paperless.store.correspondents.size, 0, label);
        const waiting = (await suggestions()).find((entry) => entry.document_id === id);
        assert.equal(waiting.proposed_metadata.title, 'New title', label);
        assert.equal(waiting.proposed_metadata.created, '2026-02-03', label);
      }
      assert.equal((await app.api('/api/navigation/counts')).json.waiting, 4, 'the menu shows the review queue');
      paperless.store.documents.clear();
      app.database((db) => { for (const table of ['processed_documents', 'review_suggestions']) db.exec(`DELETE FROM ${table}`); });
    }
  } finally {
    await use({ AI_PROVIDER: 'compatible' });
  }
});

test('an answer that is no filing answer is a failure, not an empty success', async () => {
  try {
    for (const provider of ['ollama', 'compatible']) {
      await use({ AI_PROVIDER: provider });
      for (const [index, reply] of [{ error: 'no data' }, { tags: [] }, { tags: 'Invoice', correspondent: null }, { tags: [], correspondent: { name: 'X' } }].entries()) {
        const id = index + 1;
        paperless.addDocument({ id, title: 'Old', content: CONTENT });
        state.answer = reply;
        const result = await scan();
        const label = `${provider} ${JSON.stringify(reply)}`;
        assert.deepEqual([result.processed, result.stagedForReview, result.failed], [0, 0, 1], label);
        assert.equal(app.database((db) => db.prepare('SELECT COUNT(*) FROM processed_documents').pluck().get()), 0, label);
        const manual = await app.call('/api/manual/analyze', { id, content: CONTENT });
        assert.equal(manual.status, 502, label);
        paperless.store.documents.clear();
        app.database((db) => db.exec('DELETE FROM failed_documents'));
      }
    }
    assert.deepEqual(paperless.changes(), []);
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
