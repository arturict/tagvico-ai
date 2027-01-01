'use strict';

// One data folder belongs to one Paperless. What happens when its address is
// changed, in Settings or from outside, and when the write mode changes while
// Tagvico works. The app runs as two real processes here.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { startApp } = require('./fixtures/app');
const { startFakePaperless } = require('./fixtures/fake-paperless');

const SURE = { title: 0.99, correspondent: 0.99, tags: 0.99, document_type: 0.99, document_date: 0.99, custom_fields: 0.99 };
const ANSWER = { title: 'Answer for the first archive', correspondent: 'First Archive Ltd', tags: ['First archive'], document_type: 'Invoice', document_date: '2026-02-03', language: 'en', custom_fields: {}, confidence: SURE };
const CONTENT = 'Invoice of the first archive for the month of February.';

/** An app and a second Paperless with a document of the same number. `during` runs while the AI works. */
async function start(t, settings, during = async () => {}) {
  const hooks = { during };
  const app = await startApp({ settings, reply: async () => { await hooks.during(); return ANSWER; } });
  t.after(() => app.close());
  const other = await startFakePaperless();
  t.after(() => other.close());
  app.paperless.addDocument({ id: 1, title: 'First archive document', content: CONTENT });
  other.addDocument({ id: 1, title: 'Document of somebody else', content: 'Something else entirely.' });
  return { app, other, hooks, switchPaperless: () => app.saveSettings({ PAPERLESS_API_URL: other.apiUrl }) };
}

/** Longer than the two seconds after which both processes notice saved settings. */
const noticed = () => new Promise((resolve) => setTimeout(resolve, 2_600));
const question = async (app) => (await app.call('/api/paperless-connection')).json;
/** Answers as the page does: with everything the question says. */
const answer = async (app, value, address) => {
  const { stored, connection } = await question(app);
  return app.call('/api/paperless-connection', { answer: value, stored, connection, address });
};
const count = (app, table) => app.database((db) => db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get());

test('a scan never writes its result to a Paperless that was connected meanwhile', async (t) => {
  const { app, other, hooks, switchPaperless } = await start(t, { TAGVICO_WRITE_MODE: 'automatic' });
  hooks.during = async () => { switchPaperless(); await noticed(); };
  const { json } = await app.api('/api/scan/now', {});
  assert.deepEqual(other.changes(), []);
  assert.deepEqual(app.paperless.changes(), []);
  assert.equal(json.processed, 0);
  assert.match(json.error, /its records belong to/);
  assert.equal(count(app, 'processed_documents'), 0);
  assert.equal(count(app, 'failed_documents'), 0);
});

test('work from before an answer stops, also when the old address is back', async (t) => {
  const { app, other, hooks, switchPaperless } = await start(t, { TAGVICO_WRITE_MODE: 'automatic' });
  hooks.during = async () => {
    switchPaperless();
    assert.equal((await answer(app, 'same', other.apiUrl)).status, 200);
    app.saveSettings({ PAPERLESS_API_URL: app.paperless.apiUrl });
    assert.equal((await answer(app, 'same', app.paperless.apiUrl)).status, 200);
    await noticed();
  };
  const { json } = await app.api('/api/scan/now', {});
  assert.equal(json.processed, 0);
  assert.match(json.error, /another Paperless/);
  assert.deepEqual([...app.paperless.changes(), ...other.changes()], []);
  assert.equal(count(app, 'processed_documents'), 0);
  hooks.during = async () => {};
  assert.equal((await app.api('/api/scan/now', {})).json.processed, 1, 'the next scan does the work');
});

test('a queued webhook document stays with the Paperless that announced it', async (t) => {
  const { app, other, hooks, switchPaperless } = await start(t, { TAGVICO_WRITE_MODE: 'automatic' });
  let release;
  const waiting = new Promise((resolve) => { release = resolve; });
  hooks.during = () => waiting;
  app.paperless.addDocument({ id: 2, title: 'Second', content: CONTENT });
  other.addDocument({ id: 2, title: 'Second of somebody else', content: 'Something else entirely.' });
  assert.equal((await app.api('/api/webhook/document', { document_id: 1 })).status, 202);
  assert.equal((await app.api('/api/webhook/document', { document_id: 2 })).status, 202);
  await app.until(() => app.ai.requests.length === 1, 'the first AI request');
  switchPaperless();
  assert.equal((await answer(app, 'different', other.apiUrl)).status, 200);
  await noticed();
  release();
  await app.until(() => app.log().split('could not be processed').length > 2 || other.changes().length, 'both documents to be dropped');
  assert.deepEqual(other.changes(), []);
  assert.equal(app.ai.requests.length, 1);
  assert.equal(count(app, 'failed_documents'), 0);
});

/** A suggestion that waits, an applied one, and one of every other record about a document. */
async function withRecords(t) {
  const started = await start(t, { TAGVICO_WRITE_MODE: 'review', OCR_ENABLED: 'yes', MISTRAL_API_KEY: 'fake-ocr-credential' });
  const { app, other } = started;
  app.paperless.addDocument({ id: 2, title: 'Second', content: CONTENT });
  other.addDocument({ id: 2, title: 'Second of somebody else', content: 'Something else entirely.' });
  assert.equal((await app.api('/api/scan/now', {})).json.stagedForReview, 2);
  const [waiting, applied] = (await app.api('/api/review-queue')).json.suggestions;
  assert.equal((await app.api(`/review/${applied.id}/apply`, {})).status, 200);
  const action = await app.call('/api/actions', { title: 'Pay the invoice', paperlessDocumentId: 1 });
  assert.equal(action.status, 201, action.text);
  app.database((db) => {
    const household = db.prepare('SELECT id FROM households').pluck().get();
    db.prepare('INSERT INTO agent_approvals (id, household_id, action_type, payload_json) VALUES (?, ?, ?, ?)')
      .run('approval-1', household, 'paperless.patch', JSON.stringify({ documentId: 1, patch: { title: 'Meant for the first archive' } }));
    db.prepare("INSERT INTO tag_unification_runs (id, provider_instance_id, model_id, status, tag_snapshot_hash, tags_count) VALUES ('run-1', 'compatible', 'fake-model', 'completed', 'hash', 2)").run();
    db.prepare(`INSERT INTO tag_unification_suggestions (id, run_id, source_tag_id, source_tag_name, target_tag_id, target_tag_name, reason, confidence, status)
      VALUES ('merge-1', 'run-1', 1, 'Bill', 2, 'Bills', 'Same meaning', 0.9, 'approved')`).run();
    db.prepare("INSERT INTO ocr_queue (document_id, title, reason) VALUES (1, 'First archive document', 'manual')").run();
    db.prepare("INSERT INTO failed_documents (document_id, title, failed_reason, source) VALUES (7, 'Seventh', 'ai_failed', 'ai')").run();
  });
  // The records are from this very second, and so is the change that follows.
  app.paperless.requests.length = 0;
  other.requests.length = 0;
  app.ai.requests.length = 0;
  return { ...started, waiting, applied, action: action.json };
}

const RECORDS = ['processed_documents', 'history_documents', 'original_documents', 'review_suggestions', 'action_cases', 'agent_approvals', 'tag_unification_runs', 'tag_unification_suggestions', 'ocr_queue', 'failed_documents'];

test('after a new address nothing happens until a person says which Paperless it is', async (t) => {
  const { app, other, switchPaperless, waiting, applied, action } = await withRecords(t);
  const before = RECORDS.map((table) => count(app, table));
  switchPaperless();
  await noticed();

  assert.deepEqual(await question(app), { status: 'changed', configured: other.url, stored: app.paperless.url, connection: app.connection() });
  const refused = {
    scan: await app.api('/api/scan/now', {}),
    webhook: await app.api('/api/webhook/document', { document_id: 1 }),
    review: await app.api(`/review/${waiting.id}/apply`, {}),
    restore: await app.api(`/api/history/${applied.document_id}/restore`, {}),
    rescan: await app.api('/api/reset-all-documents', {}),
    ignore: await app.api('/api/ignored', { documentId: 1 }),
    reconcile: await app.api('/api/reconciliation/run', {}),
    analyze: await app.call('/api/manual/analyze', { id: 1, content: CONTENT }),
    save: await app.call('/api/manual/update-document', { documentId: 1, title: 'New' }),
    approval: await app.call('/api/approvals/approval-1', { decision: 'approved' }),
    sync: await app.call(`/api/actions/${action.id}/sync`, {}),
    action: await app.call('/api/actions', { title: 'Another', paperlessDocumentId: 2 }),
    merge: await app.call('/api/tag-unification/merge-1/execute', { phase: 'move' }),
    analyzeTags: await app.call('/api/tag-unification', { providerInstanceId: 'compatible', modelId: 'fake-model' })
  };
  for (const [name, result] of Object.entries(refused)) {
    assert.equal(result.status, 409, `${name}: ${result.status} ${JSON.stringify(result.json)}`);
    assert.match(JSON.stringify(result.json), /same Paperless/, name);
  }
  // Both need the names of the tags from Paperless.
  for (const route of ['/api/history', '/api/history/filters']) {
    const { status, json } = await app.api(route);
    assert.equal(status, 409, `${route}: ${status} ${JSON.stringify(json)}`);
    assert.match(json.error, /same Paperless/, route);
  }
  const session = await app.call('/api/companion');
  const chat = await app.call('/api/companion', { sessionId: session.json.sessionId, messages: [{ id: '1', role: 'user', parts: [{ type: 'text', text: 'What is in document 1?' }] }] });
  assert.equal(chat.status, 409, chat.text);

  assert.deepEqual([...app.paperless.requests, ...other.requests].filter(({ method }) => method !== 'GET'), []);
  assert.equal(app.ai.requests.length, 0);
  assert.deepEqual(RECORDS.map((table) => count(app, table)), before);
  // The app itself goes on: pages, settings and the way out.
  for (const page of ['/automation', '/review', '/activity', '/settings/paperless', '/inbox', '/companion', '/tags']) {
    const { status, text } = await app.call(page);
    assert.equal(status, 200, page);
    assert.match(text, /Is this the same Paperless as before\?/, page);
  }
  assert.equal((await app.call('/api/settings/v3')).status, 200);
  assert.equal((await app.api('/api/navigation/counts')).json.waiting, 1);

  // No answer by accident: not without one, not for another address, not for somebody else.
  const seen = { stored: app.paperless.url, connection: app.connection(), address: other.url };
  for (const [body, status] of [
    [{}, 400], [{ ...seen, answer: 'yes' }, 400], [{ answer: 'different' }, 409],
    ...['stored', 'connection', 'address'].flatMap((field) => [[{ ...seen, answer: 'same', [field]: undefined }, 409], [{ ...seen, answer: 'same', [field]: 'http://elsewhere:8000' }, 409]])
  ]) {
    assert.equal((await app.call('/api/paperless-connection', body)).status, status, JSON.stringify(body));
  }
  assert.equal((await app.call('/api/paperless-connection')).json.status, 'changed');

  // The old address answers the question too.
  app.saveSettings({ PAPERLESS_API_URL: app.paperless.apiUrl });
  await noticed();
  assert.equal((await app.call('/api/paperless-connection')).json.status, 'ok');
  assert.equal((await app.api(`/review/${waiting.id}/apply`, {})).status, 200);
});

test('"the same Paperless" keeps every record and carries on', async (t) => {
  const { app, switchPaperless, waiting, other } = await withRecords(t);
  const before = RECORDS.map((table) => count(app, table));
  app.database((db) => db.prepare("UPDATE review_suggestions SET status = 'applying' WHERE id = ?").run(waiting.id));
  switchPaperless();
  const answered = await answer(app, 'same', other.url);
  assert.deepEqual([answered.status, answered.json], [200, { status: 'ok', copy: null, apiKey: null, apiKeyNeeded: false }]);
  await noticed();
  assert.deepEqual(RECORDS.map((table) => count(app, table)), before);
  assert.equal((await app.api(`/review/${waiting.id}/apply`, {})).status, 200, 'a review that was cut off is free again');
  assert.equal(other.document(waiting.document_id).title, ANSWER.title);
});

test('"a different Paperless" starts empty after a checked copy, and the way back works', async (t) => {
  const { app, other, switchPaperless, waiting } = await withRecords(t);
  const before = RECORDS.map((table) => count(app, table));
  const oldPage = app.connection();
  switchPaperless();
  const { status, json, text } = await answer(app, 'different', other.apiUrl);
  assert.equal(status, 200, text);
  for (const table of RECORDS) assert.equal(count(app, table), 0, table);
  assert.equal(count(app, 'users'), 1);
  assert.equal(count(app, 'household_members'), 1);

  const file = path.join(app.dataDirectory, json.copy);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const copy = new Database(file, { readonly: true });
  assert.deepEqual(RECORDS.map((table) => copy.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get()), before);
  copy.close();

  await noticed();
  assert.equal((await app.api(`/review/${waiting.id}/apply`, {})).status, 409);
  assert.equal((await app.api('/api/history/1/restore', {})).status, 404);
  assert.deepEqual(other.changes(), []);
  assert.equal((await app.api('/api/scan/now', {})).json.stagedForReview, 2, 'the documents of the new Paperless are all new');

  // As the message says: put the copy back, set the old address, start.
  app.saveSettings({ PAPERLESS_API_URL: app.paperless.apiUrl });
  await app.restart({ between: () => {
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(path.join(app.dataDirectory, `documents.db${suffix}`), { force: true });
    fs.renameSync(file, path.join(app.dataDirectory, 'documents.db'));
  } });
  assert.deepEqual(RECORDS.map((table) => count(app, table)), before);
  assert.equal((await app.call('/api/paperless-connection')).json.status, 'ok');
  app.saveSettings({ API_KEY: 'a-new-key-for-the-first-archive' });
  assert.equal((await app.api(`/review/${waiting.id}/apply`, {}, 'POST', oldPage)).status, 409, 'a page from before the change does not come back to life');
  assert.equal((await app.api(`/review/${waiting.id}/apply`, {})).status, 200);
});

test('nothing is deleted when the copy cannot be made', async (t) => {
  const { app, other, switchPaperless } = await withRecords(t);
  const before = RECORDS.map((table) => count(app, table));
  switchPaperless();
  fs.chmodSync(app.dataDirectory, 0o500);
  try {
    const { status, json } = await answer(app, 'different', other.apiUrl);
    assert.equal(status, 500);
    assert.match(json.error, /nothing was changed/);
  } finally {
    fs.chmodSync(app.dataDirectory, 0o700);
  }
  assert.deepEqual(RECORDS.map((table) => count(app, table)), before);
  assert.equal((await app.call('/api/paperless-connection')).json.status, 'changed');
});

test('an address changed from outside while Tagvico was off asks the same question', async (t) => {
  const { app, other, waiting } = await withRecords(t);
  await app.restart({ environment: { PAPERLESS_API_URL: other.apiUrl, DISABLE_AUTOMATIC_PROCESSING: 'no' } });
  assert.equal((await app.call('/api/paperless-connection')).json.status, 'changed');
  assert.equal((await app.api(`/review/${waiting.id}/apply`, {})).status, 409);
  assert.deepEqual(other.requests, [], 'also the scan at the start asked for nothing');
  assert.equal((await answer(app, 'same', other.apiUrl)).status, 200);
  assert.equal((await app.api(`/review/${waiting.id}/apply`, {})).status, 200);
});

test('the first start takes the configured address over, with or without "/api"', async (t) => {
  const { app, waiting } = await withRecords(t);
  // As an older version left it: no identity, and an address without "/api".
  app.saveSettings({ PAPERLESS_API_URL: `${app.paperless.url}/` });
  await app.restart({ between: () => app.database((db) => {
    db.exec('DROP TABLE paperless_identity');
    assert.equal(db.pragma('user_version', { simple: true }), 7, 'version 3.5.1 refuses a newer schema');
  }) });
  assert.equal((await app.call('/api/paperless-connection')).json.status, 'ok');
  assert.equal((await app.api(`/review/${waiting.id}/apply`, {})).status, 200);
  app.saveSettings({ PAPERLESS_API_URL: app.paperless.apiUrl });
  await noticed();
  assert.equal((await app.call('/api/paperless-connection')).json.status, 'ok', 'the same address written in another way');
  assert.equal((await app.api('/api/scan/now', {})).status, 200);
});

test('an identity that cannot be read stops every write and says so', async (t) => {
  const { app, waiting } = await withRecords(t);
  for (const damage of ["UPDATE paperless_identity SET connection = ''", 'UPDATE paperless_identity SET connection = x\'00\'', 'DROP TABLE paperless_identity']) {
    app.database((db) => db.exec(damage));
    assert.equal((await app.call('/api/paperless-connection')).json.status, 'unreadable', damage);
    for (const [route, body] of [[`/review/${waiting.id}/apply`, {}], ['/api/scan/now', {}], ['/api/webhook/document', { document_id: 1 }], ['/manual/updateDocument', { documentId: 1, title: 'New' }]]) {
      const { status, json } = await app.api(route, body);
      assert.equal(status, 503, `${route} after ${damage}`);
      assert.match(JSON.stringify(json), /cannot read which Paperless/);
    }
    // A page opened after the table is gone makes a new one, like the first start does.
    if (!damage.startsWith('DROP')) assert.match((await app.call('/automation')).text, /cannot read which Paperless/);
  }
  assert.deepEqual(app.paperless.changes(), []);
});

test('a review or an OCR job cut off by a restart does not block its document', async (t) => {
  const { app } = await start(t, { TAGVICO_WRITE_MODE: 'review' });
  await app.restart({ between: () => app.database((db) => db.prepare("INSERT INTO review_suggestions (document_id, title, status) VALUES (1, 'First', 'staging')").run()) });
  assert.equal((await app.api('/api/scan/now', {})).json.stagedForReview, 1);
});

test('a manual analysis is for the Paperless of its preview', async (t) => {
  const { app, other, switchPaperless } = await start(t, { TAGVICO_WRITE_MODE: 'review' });
  const { json: preview } = await app.call('/api/manual/preview/1');
  switchPaperless();
  assert.equal((await answer(app, 'different', other.apiUrl)).status, 200);
  await noticed();
  const analysis = await app.call('/api/manual/analyze', { id: 1, content: preview.content, connection: preview.connection });
  assert.equal(analysis.status, 409, analysis.text);
  assert.match(analysis.json.error, /Reload the page/);
  assert.equal(app.ai.requests.length, 0);
  const { json: fresh } = await app.call('/api/manual/preview/1');
  assert.equal((await app.call('/api/manual/analyze', { id: 1, content: fresh.content, connection: fresh.connection })).status, 200);
});

test('switching to "Review first" while the AI works stops the write, and nothing is created', async (t) => {
  const { app, hooks } = await start(t, { TAGVICO_WRITE_MODE: 'automatic' });
  hooks.during = async () => app.saveSettings({ TAGVICO_WRITE_MODE: 'review' });
  const { json } = await app.api('/api/scan/now', {});
  assert.deepEqual(app.paperless.changes(), []);
  assert.equal(json.processed, 0);
  assert.equal(json.stagedForReview, 1);
  const [suggestion] = (await app.api('/api/review-queue')).json.suggestions;
  assert.equal(suggestion.proposed_metadata.title, ANSWER.title);
});

/** The state after "A different Paperless": the second one has suggestions and an applied change of its own. */
async function withTwoArchives(t) {
  const started = await withRecords(t);
  const { app, other, switchPaperless } = started;
  const oldPage = app.connection();
  switchPaperless();
  assert.equal((await answer(app, 'different', other.apiUrl)).status, 200);
  await noticed();
  assert.equal((await app.api('/api/scan/now', {})).json.stagedForReview, 2);
  const [fresh, applied] = (await app.api('/api/review-queue')).json.suggestions;
  assert.equal((await app.api(`/review/${applied.id}/apply`, {})).status, 200);
  other.requests.length = 0;
  app.ai.requests.length = 0;
  return { ...started, oldPage, fresh, newlyApplied: applied };
}

test('a page of the old Paperless cannot approve, restore, analyse or save anything in the new one', async (t) => {
  const { app, other, oldPage, fresh, newlyApplied, waiting, applied } = await withTwoArchives(t);
  const known = new Set([waiting.id, applied.id]);
  assert.ok(!known.has(fresh.id) && !known.has(newlyApplied.id), 'the number of a deleted suggestion is never used again');
  const session = (await app.call('/api/companion')).json.sessionId;
  const requests = [
    ['call', `/api/review-queue/${fresh.id}`, { action: 'apply' }],
    ['call', `/api/review-queue/${waiting.id}`, { action: 'apply' }],
    ['api', `/review/${fresh.id}/apply`, {}],
    ['api', `/review/${fresh.id}/reject`, {}],
    ['api', `/api/history/${newlyApplied.document_id}/restore`, {}],
    ['api', `/api/history/${newlyApplied.document_id}/rescan`, {}],
    ['call', '/api/manual/analyze', { id: 1, content: CONTENT }],
    ['call', '/api/manual/update-document', { documentId: 1, title: 'Title of the first archive' }],
    ['call', '/api/actions', { title: 'Pay', paperlessDocumentId: 1 }],
    ['call', '/api/companion', { sessionId: session, messages: [{ id: '1', role: 'user', parts: [{ type: 'text', text: `About this: ${CONTENT}` }] }] }],
    ['api', '/api/scan/now', {}]
  ];
  for (const [client, route, body] of requests) {
    const old = await app[client](route, body, 'POST', oldPage);
    assert.equal(old.status, 409, `${route}: ${JSON.stringify(old.json)}`);
    assert.match(JSON.stringify(old.json), /Reload the page/, route);
    if (route === '/api/scan/now') continue;
    const silent = await app[client](route, body, 'POST', '');
    assert.equal(silent.status, 409, `${route} without a connection`);
    assert.match(JSON.stringify(silent.json), /does not say which Paperless/, route);
  }
  assert.deepEqual(other.changes(), []);
  assert.equal(app.ai.requests.length, 0);
  assert.equal((await app.api('/api/review-queue')).json.suggestions.length, 1);
  // In the body it counts as well, and two different ones never pass.
  assert.equal((await app.api(`/review/${fresh.id}/reject`, { connection: oldPage }, 'POST', app.connection())).status, 409);
  assert.equal((await app.api(`/review/${fresh.id}/apply`, { connection: app.connection() }, 'POST', '')).status, 200);
});

test('an answer only counts for the question that was on the screen', async (t) => {
  const { app, other, switchPaperless } = await withRecords(t);
  const third = await startFakePaperless();
  t.after(() => third.close());
  const before = RECORDS.map((table) => count(app, table));
  switchPaperless();
  const seen = await question(app);
  const late = { answer: 'same', stored: seen.stored, connection: seen.connection, address: seen.configured };
  // Somebody else connects a third Paperless meanwhile, and after that the second one again.
  app.saveSettings({ PAPERLESS_API_URL: third.apiUrl });
  assert.equal((await answer(app, 'different', third.apiUrl)).status, 200);
  switchPaperless();
  assert.equal((await question(app)).stored, third.url);
  assert.equal((await app.call('/api/paperless-connection', late)).status, 409);
  assert.equal((await question(app)).status, 'changed');
  assert.notDeepEqual(RECORDS.map((table) => count(app, table)), before);

  // Both addresses are the same as before, but the question is another one.
  const again = await question(app);
  assert.equal((await answer(app, 'same', other.apiUrl)).status, 200);
  app.saveSettings({ PAPERLESS_API_URL: third.apiUrl });
  assert.equal((await answer(app, 'same', third.apiUrl)).status, 200);
  switchPaperless();
  const { stored, configured } = await question(app);
  assert.deepEqual([stored, configured], [again.stored, again.configured]);
  assert.equal((await app.call('/api/paperless-connection', { answer: 'different', stored, address: configured, connection: again.connection })).status, 409);
});

test('a lost identity is a question, not a first start', async (t) => {
  const { app, other, waiting } = await withRecords(t);
  const before = RECORDS.map((table) => count(app, table));
  await app.restart({ environment: { PAPERLESS_API_URL: other.apiUrl, DISABLE_AUTOMATIC_PROCESSING: 'no' }, between: () => app.database((db) => db.exec('DELETE FROM paperless_identity')) });
  const lost = await question(app);
  assert.deepEqual({ ...lost, connection: null }, { status: 'changed', configured: other.url, stored: null, connection: null });
  assert.match(lost.connection, /^[0-9a-f]{32}$/);
  assert.match((await app.call('/review')).text, /Which address its records belong to is unknown/);
  assert.equal((await app.api(`/review/${waiting.id}/apply`, {})).status, 409);
  assert.equal((await app.api('/api/scan/now', {})).status, 409);
  assert.deepEqual(other.requests, []);
  assert.deepEqual(RECORDS.map((table) => count(app, table)), before);
  assert.equal((await app.call('/api/paperless-connection', { answer: 'same', connection: lost.connection, address: lost.configured })).status, 409, 'the page has to know that the old address is unknown');
  assert.equal((await answer(app, 'same', other.apiUrl)).status, 200);
  assert.equal((await question(app)).status, 'ok');
  // Also while Tagvico runs.
  app.database((db) => db.exec('DELETE FROM paperless_identity'));
  assert.equal((await app.api(`/review/${waiting.id}/apply`, {}, 'POST', 'x')).status, 409);
  assert.equal((await question(app)).stored, null);
  assert.deepEqual(other.changes(), []);
});

test('a new installation starts without an address and takes the first one over', async (t) => {
  const { app } = await start(t, { PAPERLESS_API_URL: '', TAGVICO_WRITE_MODE: 'review' });
  const none = await question(app);
  assert.deepEqual(none, { status: 'none', configured: '', connection: app.connection() });
  assert.equal((await app.call('/automation')).status, 200);
  app.saveSettings({ PAPERLESS_API_URL: app.paperless.apiUrl });
  await noticed();
  assert.deepEqual(await question(app), { status: 'ok', configured: app.paperless.url, stored: app.paperless.url, connection: none.connection });
  assert.equal((await app.api('/api/scan/now', {})).json.stagedForReview, 1);
});

test('records from before the first address are not given to it without a question', async (t) => {
  const { app } = await start(t, { PAPERLESS_API_URL: '' });
  app.database((db) => db.prepare("INSERT INTO ignored_documents (document_id, reason) VALUES (1, 'restored')").run());
  app.saveSettings({ PAPERLESS_API_URL: app.paperless.apiUrl });
  await noticed();
  const { status, stored } = await question(app);
  assert.deepEqual([status, stored], ['changed', null]);
});

const root = path.join(__dirname, '..');

/** Changes that work without a connection, because they name no record and carry no text of a document. A new one needs a reason. */
const FOR_EVERY_PAPERLESS = [
  // The signed-in person, the settings and what makes the connection.
  /^\/(?:login|setup|settings)$/, /^\/api\/(?:key-regenerate|mfa|telemetry|paperless|chatgpt|codex|copilot|compatible|auth|setup|settings|providers|household\/members(?:\/1)?$)/,
  // The question itself, which has its own check.
  /^\/api\/paperless-connection$/,
  // Work on whatever is there now.
  /^\/api\/(?:webhook\/document|scan\/(?:now|stop)|reconciliation\/run|reset-all-documents|settings\/clear-tag-cache|tag-groups)$/,
  // Removed long ago; they only say so.
  /^\/(?:chat\/message|manual\/playground)$/
];

test('every other change has to say for which Paperless it was made', async (t) => {
  const { app } = await start(t, {});
  const express = [...fs.readFileSync(path.join(root, 'routes/setup.ts'), 'utf8').matchAll(/^router\.(post|put|patch|delete)\('([^']+)'/gm)]
    .map(([, method, route]) => ['api', method.toUpperCase(), route]);
  const next = fs.readdirSync(path.join(root, 'src/app/api'), { recursive: true }).filter((file) => file.endsWith('route.ts')).flatMap((file) => (
    [...fs.readFileSync(path.join(root, 'src/app/api', file), 'utf8').matchAll(/^export (?:const|async function) (POST|PUT|PATCH|DELETE)\b/gm)]
      .map(([, method]) => ['call', method, `/api/${path.dirname(file)}`])
  ));
  assert.ok(express.length > 40 && next.length > 30, `${express.length} and ${next.length} routes`);
  const checked = [];
  for (const [client, method, pattern] of [...express, ...next]) {
    const route = pattern.replace(/:\w+|\[\w+\]/g, '1');
    if (FOR_EVERY_PAPERLESS.some((allowed) => allowed.test(route))) continue;
    for (const [from, message] of [['', /does not say which Paperless/], ['of-another-one', /connected to another Paperless/]]) {
      const { status, json } = await app[client](route, {}, method, from);
      assert.equal(status, 409, `${method} ${route} accepts "${from}": ${JSON.stringify(json)}`);
      assert.match(json.error, message, `${method} ${route}`);
    }
    checked.push(route);
  }
  assert.ok(checked.length >= 35, checked.join('\n'));
});

test('everything a person can act on comes with its connection', async (t) => {
  const { app } = await withRecords(t);
  for (const route of ['/api/review-queue', '/api/history', '/api/history/1/details', '/api/failures', '/api/ignored', '/api/ocr/queue', '/api/tag-exceptions', '/api/tags/unmanaged', '/manual/preview/1']) {
    assert.equal((await app.api(route)).connection, app.connection(), route);
  }
  for (const route of ['/api/review-queue', '/api/actions', '/api/approvals', '/api/companion', '/api/companion/sessions', '/api/tag-unification', '/api/manual/preview/1', '/api/manual/documents']) {
    assert.equal((await app.call(route)).connection, app.connection(), route);
  }
  // A page carries it for the browser, which sends it with everything (src/lib/client/api-fetch.ts).
  for (const page of ['/review', '/inbox', '/companion', '/activity', '/tags']) assert.ok((await app.call(page)).text.includes(app.connection()), page);
});

test('the browser sends requests only through the function that adds the connection', () => {
  for (const file of fs.readdirSync(path.join(root, 'src'), { recursive: true }).filter((name) => /\.tsx?$/.test(name))) {
    const code = fs.readFileSync(path.join(root, 'src', file), 'utf8');
    if (!code.startsWith("'use client'") && !file.startsWith('components/') && !file.startsWith('lib/client/')) continue;
    if (file === 'lib/client/api-fetch.ts') continue;
    assert.doesNotMatch(code, /(?<![\w.])fetch\(|XMLHttpRequest|sendBeacon|new WebSocket|useActionState/, `${file}: use apiFetch()`);
    if (/new DefaultChatTransport\(/.test(code)) assert.match(code, /fetch: apiFetch/, file);
  }
});
