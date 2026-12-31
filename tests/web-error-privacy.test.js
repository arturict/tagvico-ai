'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { startApp } = require('./fixtures/app');

const CREDENTIAL = 'fake-provider-credential';
const DOCUMENT_TEXT = 'Synthetic patient Ada Example owes 120.50 for a private treatment';
/** A gateway that repeats the whole request in its error, which some really do. */
const echo = (body, headers) => `Bad request: ${JSON.stringify({ body, authorization: headers.authorization })}`;
const filing = { title: 'Synthetic invoice', tags: [], correspondent: 'Example Supplier', document_date: '2026-07-15', confidence: { title: 1, tags: 1, correspondent: 1, document_date: 1 } };
let answer;
let app;

test.before(async () => {
  app = await startApp({ reply: (request) => answer ? answer(request) : filing });
  app.paperless.addDocument({ id: 1, title: 'Scan' });
});
test.after(() => app.close());

function assertPrivate(text, where) {
  assert.doesNotMatch(text, new RegExp(CREDENTIAL), `${where} contains the provider key`);
  assert.doesNotMatch(text, /Ada Example|private treatment/, `${where} contains document text`);
  assert.ok(!text.includes(app.paperless.token), `${where} contains the Paperless token`);
}

for (const provider of ['compatible', 'ollama']) {
  test(`a failed manual analysis with ${provider} answers with an error and without the request`, async () => {
    app.saveSettings({ AI_PROVIDER: provider });
    await new Promise((resolve) => setTimeout(resolve, 2500));
    for (const status of [400, 401, 500]) {
      app.ai.fail(status, echo, 5);
      const { status: answered, text, json } = await app.call('/api/manual/analyze', { id: 1, content: DOCUMENT_TEXT });
      app.ai.clearFaults();
      assert.equal(answered, 502, text);
      assert.deepEqual(Object.keys(json), ['error']);
      assert.match(json.error, new RegExp(`HTTP ${status}`));
      assertPrivate(text, `the ${status} answer`);
    }
    assertPrivate(app.log(), 'the log');
  });
}

test('an analysis that works still returns the suggestions', async () => {
  const { status, json } = await app.call('/api/manual/analyze', { id: 1, content: DOCUMENT_TEXT });
  assert.equal(status, 200);
  assert.equal(json.document.title, 'Synthetic invoice');
  assert.deepEqual(Object.keys(json).sort(), ['document', 'metrics', 'truncated']);
});

test('an answer that is no JSON fails the document, and neither the answer nor a title is logged', async () => {
  const quote = `Sorry, I cannot do this. The text says: ${DOCUMENT_TEXT}`;
  answer = () => quote;
  app.paperless.store.documents.delete(1);
  const { id } = app.paperless.addDocument({ title: 'Ada Example private treatment', content: `${DOCUMENT_TEXT}. `.repeat(5) });
  try {
    const { status, text } = await app.call('/api/manual/analyze', { id, content: DOCUMENT_TEXT });
    assert.equal(status, 502, text);
    assertPrivate(text, 'the answer');
    const scan = await fetch(`${app.backendUrl}/api/scan/now`, { method: 'POST', headers: { 'x-api-key': app.apiKey } });
    const result = await scan.text();
    assert.equal(scan.status, 200, result);
    assertPrivate(result, 'the scan result');
    assert.equal(JSON.parse(result).failed, 1);
    assert.equal(app.database((db) => db.prepare('SELECT COUNT(*) AS n FROM processed_documents WHERE document_id = ?').get(id).n), 0, 'not recorded as processed');
    assert.equal(app.paperless.requests.some(({ method }) => method === 'PATCH'), false);
  } finally {
    answer = undefined;
  }
  assertPrivate(app.log(), 'the log');
});
