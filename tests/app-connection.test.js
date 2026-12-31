'use strict';

// What somebody changes in Settings while Tagvico works: the connected
// Paperless and the write mode. The app runs as two real processes here.

const test = require('node:test');
const assert = require('node:assert/strict');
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

test('a scan never writes its result to a Paperless that was connected meanwhile', async (t) => {
  const { app, other, hooks, switchPaperless } = await start(t, { TAGVICO_WRITE_MODE: 'automatic' });
  // Longer than the two seconds after which the backend notices saved settings.
  hooks.during = async () => { switchPaperless(); await new Promise((resolve) => setTimeout(resolve, 2_600)); };
  const { json } = await app.api('/api/scan/now', {});
  assert.deepEqual(other.changes(), []);
  assert.deepEqual(app.paperless.changes(), []);
  assert.equal(other.document(1).title, 'Document of somebody else');
  assert.equal(json.processed, 0);
  assert.match(json.error, /another Paperless/);
  assert.equal(app.database((db) => db.prepare('SELECT COUNT(*) FROM processed_documents').pluck().get()), 0);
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
  await new Promise((resolve) => setTimeout(resolve, 2_600));
  release();
  await app.until(() => app.log().split('another Paperless').length > 2 || other.changes().length, 'both documents to be dropped');
  assert.deepEqual(other.changes(), []);
  assert.equal(app.ai.requests.length, 1);
});

test('stored suggestions and snapshots only go to the Paperless they were made for', async (t) => {
  const { app, other, switchPaperless } = await start(t, { TAGVICO_WRITE_MODE: 'review' });
  app.paperless.addDocument({ id: 2, title: 'Second', content: CONTENT });
  other.addDocument({ id: 2, title: 'Second of somebody else' });
  assert.equal((await app.api('/api/scan/now', {})).json.stagedForReview, 2);
  const [first, second] = (await app.api('/api/review-queue')).json.suggestions;
  assert.equal((await app.api(`/review/${second.id}/apply`, {})).status, 200);
  // SQLite keeps whole seconds.
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  switchPaperless();
  await new Promise((resolve) => setTimeout(resolve, 2_600));

  const applied = await app.api(`/review/${first.id}/apply`, {});
  assert.equal(applied.status, 409);
  assert.match(JSON.stringify(applied.json), /another Paperless/);
  const restored = await app.api(`/api/history/${second.document_id}/restore`, {});
  assert.equal(restored.status, 409);
  assert.match(restored.json.error, /another Paperless/);
  assert.deepEqual(other.changes(), []);
});

test('approvals, linked actions, tag merges and OCR jobs only reach the Paperless they were made for', async (t) => {
  const { app, other, switchPaperless } = await start(t, { TAGVICO_WRITE_MODE: 'review', OCR_ENABLED: 'yes', MISTRAL_API_KEY: 'fake-ocr-credential' });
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
  });
  for (const paperless of [app.paperless, other]) for (const name of ['Bill', 'Bills']) paperless.add('tags', { name });
  other.document(1).tags = [1];
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  switchPaperless();
  await new Promise((resolve) => setTimeout(resolve, 2_600));
  app.paperless.requests.length = 0;
  other.requests.length = 0;

  const answers = {
    approval: await app.call('/api/approvals/approval-1', { decision: 'approved' }),
    sync: await app.call(`/api/actions/${action.json.id}/sync`, {}),
    merge: await app.call('/api/tag-unification/merge-1/execute', { phase: 'move' })
  };
  for (const [name, answer] of Object.entries(answers)) {
    assert.ok(answer.status >= 400, `${name}: ${answer.status} ${answer.text}`);
    assert.match(answer.text, /another Paperless/, name);
  }
  const ocr = await fetch(`${app.backendUrl}/api/ocr/process/1`, { method: 'POST', headers: { 'x-api-key': app.apiKey } });
  assert.match(await ocr.text(), /another Paperless/);
  assert.deepEqual(other.changes(), []);
  assert.deepEqual(app.paperless.changes(), []);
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
