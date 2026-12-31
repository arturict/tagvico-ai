const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startRuntime } = require('./fixtures/runtime');

let runtime;
test.before(async () => { runtime = await startRuntime(); });
test.after(() => runtime.close());

// The web process saves settings to this file while the backend is running.
const save = (mode) => fs.writeFileSync(path.join(runtime.dataDirectory, '.env'), `TAGVICO_WRITE_MODE=${mode}\n# ${mode}\n`);
const addDocument = (id) => runtime.paperless.addDocument({ id, title: `Scan ${id}`, content: 'Synthetic invoice text that is long enough to be analyzed.' });
const writes = () => runtime.paperless.requests.filter((entry) => entry.method === 'PATCH').length;

test('a scan or webhook right after saving follows the saved write mode', async () => {
  save('automatic');
  addDocument(1);
  assert.equal((await runtime.pipeline.runScan('manual')).processed, 1);
  assert.equal(writes(), 1);

  save('review');
  addDocument(2);
  const result = await runtime.pipeline.runScan('manual');
  assert.equal(result.processed, 0);
  assert.equal(result.stagedForReview, 1);

  save('automatic');
  addDocument(3);
  await runtime.pipeline.runScan('manual');
  assert.equal(writes(), 2);
  save('review');
  addDocument(4);
  runtime.pipeline.enqueueWebhookDocument({ id: 4, title: 'Scan 4' }, null);
  const { listPendingSuggestions } = runtime.load('services/reviewService.js');
  for (let attempt = 0; attempt < 100 && (await listPendingSuggestions(10)).length < 2; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual((await listPendingSuggestions(10)).map((entry) => Number(entry.document_id)).sort(), [2, 4]);
  assert.equal(writes(), 2, 'review first never writes');
});
