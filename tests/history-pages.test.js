'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const express = require('express');
const { startRuntime } = require('./fixtures/runtime');

let runtime;
let server;
let base;
const get = async (url) => {
  const response = await fetch(`${base}${url}`, { headers: { 'x-api-key': 'runtime-api-key' } });
  assert.equal(response.status, 200, url);
  return response.json();
};
const tagRequests = () => runtime.paperless.requests.filter((entry) => entry.path === '/api/tags/').length;

test.before(async () => {
  runtime = await startRuntime();
  const app = express();
  app.use(require('cookie-parser')());
  app.use(runtime.load('routes/setup.js'));
  server = await new Promise((resolve) => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => { server.closeAllConnections(); server.close(); await runtime.close(); });

test('history shows tag names without asking Paperless for all tags on every page', async () => {
  const { documents, paperless, load } = runtime;
  const [first, second] = ['Zoo', 'apple'].map((name) => paperless.add('tags', { name }));
  await documents.addToHistory(11, [first.id, second.id], 'One', 'Beta AG');
  await documents.addToHistory(12, [first.id, 9999], 'Two', 'Alpha AG');
  await documents.addToHistory(12, [], 'Two again', null);

  const before = tagRequests();
  const page = await get('/api/history?length=10');
  assert.equal(page.recordsTotal, 3);
  const tagsOf = (title) => page.data.find((row) => row.title === title).tags.map((tag) => tag.name);
  assert.deepEqual(tagsOf('One').sort(), ['Zoo', 'apple'].sort());
  assert.deepEqual(tagsOf('Two'), ['Zoo'], 'a deleted tag is left out');
  await get('/api/history?length=10');
  const filters = await get('/api/history/filters');
  assert.deepEqual(filters.correspondents, ['Alpha AG', 'Beta AG']);
  assert.deepEqual(filters.tags.map((tag) => tag.name), ['apple', 'Zoo']);
  assert.equal(tagRequests() - before, 1);

  // A tag created after the last look appears as soon as a document has it.
  const service = load('services/paperlessService.js');
  const added = paperless.add('tags', { name: 'New' });
  await documents.addToHistory(13, [added.id], 'Three', null);
  service.lastTagRefresh -= 31_000;
  const next = await get('/api/history?length=10');
  assert.deepEqual(next.data.find((row) => row.title === 'Three').tags.map((tag) => tag.name), ['New']);
});

test('the dashboard averages come from all requests', async () => {
  await runtime.documents.addOpenAIMetrics(1, 100, 20, 120);
  await runtime.documents.addOpenAIMetrics(2, 201, 21, 222);
  assert.deepEqual(await runtime.documents.getTokenTotals(), { count: 2, prompt: 301, completion: 41, total: 342 });
  const dashboard = await get('/api/dashboard');
  assert.match(JSON.stringify(dashboard.summary), /342/);
});
