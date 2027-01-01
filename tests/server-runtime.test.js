'use strict';

// Starts the compiled server the way production does, with a data directory
// that is already set up and a stub Paperless-ngx, and talks to it over HTTP.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawn } = require('node:child_process');

const { startFakePaperless } = require('./fixtures/fake-paperless');

const root = path.resolve(__dirname, '..');
const serverPath = path.join(root, 'dist/server.js');
const oldKey = 'server-runtime-old-key';
const prompt = 'First line # not a comment\nSecond line: "quoted"\n\nLast line';

const listen = (server) => new Promise((resolve) => {
  server.listen(0, '127.0.0.1', () => resolve(server.address().port));
});

async function freePort() {
  const server = http.createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function until(check, message) {
  const deadline = Date.now() + 180_000;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(message());
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function startServer(t, { port, paperlessPort, automatic, settings = {} }) {
  // Installs below a hidden folder must work too, so the name starts with a dot.
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), '.tagvico-server-'));
  const dataDir = path.join(cwd, 'data');
  fs.mkdirSync(dataDir);
  fs.mkdirSync(path.join(cwd, 'docs-site/v3'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'docs-site/index.html'), 'documentation overview');
  fs.writeFileSync(path.join(cwd, 'docs-site/v3/index.html'), 'bundled v3');
  fs.writeFileSync(path.join(dataDir, '.env'), [
    'TAGVICO_AI_INITIAL_SETUP=yes',
    `PAPERLESS_API_URL=http://127.0.0.1:${paperlessPort}/api`,
    'PAPERLESS_API_TOKEN=server-runtime-token',
    `API_KEY=${oldKey}`,
    'AI_PROVIDER=ollama',
    `SYSTEM_PROMPT='${prompt}'`,
    ...Object.entries(settings).map(([name, value]) => `${name}=${value}`),
    ''
  ].join('\n'));
  // A fresh price cache keeps the server from fetching models.dev.
  fs.writeFileSync(path.join(dataDir, 'model-pricing-cache.json'), JSON.stringify({ fetchedAt: Date.now(), source: 'test', models: {} }));
  // Start from a clean environment so settings of the machine cannot leak in.
  const environment = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'SystemRoot', 'LANG']
    .filter(name => process.env[name]).map(name => [name, process.env[name]]));
  const child = spawn(process.execPath, [serverPath], {
    cwd,
    env: {
      ...environment,
      TAGVICO_AI_PORT: String(port),
      TAGVICO_DATA_DIR: dataDir,
      TAGVICO_AUTH_SECRET: 's'.repeat(48),
      TAGVICO_TELEMETRY_ENABLED: 'no',
      ...(automatic === undefined ? {} : { DISABLE_AUTOMATIC_PROCESSING: automatic ? 'no' : 'yes' })
    }
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  t.after(async () => {
    child.kill('SIGKILL');
    await exited;
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  return { child, dataDir, exited, output: () => output };
}

const call = (port, method, route, { key = oldKey, body, connection } = {}) => fetch(`http://127.0.0.1:${port}${route}`, {
  method,
  redirect: 'manual',
  headers: { 'x-api-key': key, ...(connection ? { 'x-tagvico-connection': connection } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
  ...(body ? { body: JSON.stringify(body) } : {})
});

test('the configured server answers bodiless requests, nested queries and API key changes', async (t) => {
  const paperless = http.createServer((_request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ count: 0, next: null, previous: null, results: [] }));
  });
  t.after(() => paperless.close());
  const port = await freePort();
  const server = startServer(t, { port, paperlessPort: await listen(paperless), automatic: false });
  await until(() => call(port, 'GET', '/health').then((response) => response.ok, () => false), server.output);

  // Express 5 leaves req.body undefined here; destructuring it would be a 500.
  const connection = (await call(port, 'GET', '/api/history?draw=1')).headers.get('x-tagvico-connection');
  assert.equal((await call(port, 'POST', '/api/reset-documents', { connection })).status, 400);
  assert.equal((await call(port, 'POST', '/api/webhook/document')).status, 400);

  const sql = require('better-sqlite3');
  const database = new sql(path.join(server.dataDir, 'documents.db'));
  const insert = database.prepare("INSERT INTO history_documents (document_id, tags, title, correspondent) VALUES (?, '[]', ?, '')");
  insert.run(1, 'Alpha invoice');
  insert.run(2, 'Beta contract');
  database.close();
  const history = await call(port, 'GET', '/api/history?draw=1&start=0&length=10&search%5Bvalue%5D=Beta');
  assert.equal(history.status, 200);
  assert.deepEqual((await history.json()).data.map((row) => row.title), ['Beta contract']);

  // Next.js strips trailing slashes, so these must answer without a redirect.
  assert.equal((await call(port, 'GET', '/docs')).status, 200);
  const docs = await call(port, 'GET', '/docs/v3');
  assert.equal(docs.status, 200);
  assert.match(await docs.text(), /bundled v3/);
  assert.equal((await call(port, 'GET', '/docs/v99')).status, 404);
  const apiDocs = await call(port, 'GET', '/api-docs');
  assert.equal(apiDocs.status, 200);
  const assets = [...(await apiDocs.text()).matchAll(/(?:href|src)="([^"]+)"/g)].map((match) => match[1]);
  assert.ok(assets.length > 3);
  for (const asset of assets) {
    const response = await call(port, 'GET', asset);
    assert.equal(response.status, 200, asset);
    assert.doesNotMatch(response.headers.get('content-type'), /text\/html/, asset);
  }
  const specification = await call(port, 'GET', '/api-docs/openapi.json');
  assert.match(specification.headers.get('content-type'), /application\/json/);
  assert.match((await specification.json()).openapi, /^3\./);

  const regenerated = await call(port, 'POST', '/api/key-regenerate');
  assert.equal(regenerated.status, 200);
  const newKey = (await regenerated.json()).success;
  assert.match(newKey, /^[0-9a-f]{64}$/);
  const persisted = require('dotenv').parse(fs.readFileSync(path.join(server.dataDir, '.env')));
  assert.equal(persisted.API_KEY, newKey);
  assert.equal(persisted.SYSTEM_PROMPT, prompt, 'regenerating the key must not damage other settings');
  assert.equal((await call(port, 'GET', '/api/history?draw=1')).status, 401, 'the old key must stop working');
  assert.equal((await call(port, 'GET', '/api/history?draw=1', { key: newKey })).status, 200);
});

test('the startup scan holds the scan lock until it finishes', async (t) => {
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  let documentsRequested = false;
  const paperless = http.createServer(async (request, response) => {
    if (request.url.startsWith('/api/documents/')) {
      documentsRequested = true;
      await blocked;
    }
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ count: 1, next: null, previous: null, results: request.url.startsWith('/api/users/') ? [{ id: 1, username: 'tagvico' }] : [] }));
  });
  t.after(() => { release(); paperless.close(); });
  const port = await freePort();
  const server = startServer(t, { port, paperlessPort: await listen(paperless), automatic: true });
  await until(() => documentsRequested, server.output);

  assert.equal((await call(port, 'POST', '/api/scan/now')).status, 409, 'a second scan must not run in parallel');
  assert.equal((await call(port, 'POST', '/api/scan/stop')).status, 200, 'Stop must reach the startup scan');
  release();
  await until(() => call(port, 'POST', '/api/scan/stop').then((response) => response.status === 409), server.output);
});

test('schedules start without a restart once setup is finished and Paperless is back', async (t) => {
  const paperlessPort = await freePort();
  const port = await freePort();
  const server = startServer(t, {
    port,
    paperlessPort,
    settings: { TAGVICO_AI_INITIAL_SETUP: 'no', DISABLE_AUTOMATIC_PROCESSING: 'yes' }
  });
  await until(() => call(port, 'GET', '/health').then((response) => response.ok, () => false), server.output);
  assert.match(server.output(), /Setup not completed/);

  const file = path.join(server.dataDir, '.env');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8')
    .replaceAll('TAGVICO_AI_INITIAL_SETUP=no', 'TAGVICO_AI_INITIAL_SETUP=yes')
    .replace('DISABLE_AUTOMATIC_PROCESSING=yes', 'DISABLE_AUTOMATIC_PROCESSING=no')
    .concat('SCAN_INTERVAL="* * * * * *"\n'));
  await until(() => /Starting scheduled scan/.test(server.output()), server.output);
  const paperless = await startFakePaperless({ port: paperlessPort, token: 'server-runtime-token' });
  t.after(() => paperless.close());
  await until(() => paperless.requests.some((entry) => entry.path === '/api/documents/'), server.output);
});

test('the webhook checks the key and the document, and answers before the analysis', async (t) => {
  const paperless = await startFakePaperless({ token: 'server-runtime-token' });
  t.after(() => paperless.close());
  paperless.addDocument({ id: 12, title: 'Announced', content: 'Synthetic text that is long enough.' });
  const port = await freePort();
  const server = startServer(t, { port, paperlessPort: Number(new URL(paperless.url).port), automatic: false });
  await until(() => call(port, 'GET', '/health').then((response) => response.ok, () => false), server.output);
  const announce = async (body, key) => {
    const response = await call(port, 'POST', '/api/webhook/document', { body, ...(key ? { key } : {}) });
    return { status: response.status, body: await response.json() };
  };

  assert.equal((await announce({ url: 'https://paperless.example.com/documents/12/' }, 'wrong-key')).status, 401);
  assert.equal((await announce({ url: 'https://paperless.example.com/dashboard' })).status, 400);
  assert.equal((await announce({ url: 'https://paperless.example.com/documents/99/' })).status, 404);
  paperless.fail('GET /api/documents/12', 500, 1);
  assert.equal((await announce({ document_id: 12 })).status, 502, 'Paperless repeats a webhook that failed');

  const accepted = await announce({ url: 'https://paperless.example.com/documents/12' });
  assert.equal(accepted.status, 202);
  assert.equal(accepted.body.documentId, 12);

  const started = await call(port, 'POST', '/api/scan/now?wait=false');
  assert.equal(started.status, 202);
  const status = await until(async () => {
    const current = await (await call(port, 'GET', '/api/processing-status')).json();
    return current.scan.last && current;
  }, server.output);
  assert.equal(status.scan.running, false);
  assert.equal(status.scan.last.source, 'manual');
});

test('the server exits with an error when its port is taken', async (t) => {
  const occupant = http.createServer();
  const port = await new Promise((resolve) => occupant.listen(0, () => resolve(occupant.address().port)));
  t.after(() => occupant.close());
  const server = startServer(t, { port, paperlessPort: port, automatic: false });
  assert.equal(await server.exited, 1);
  assert.match(server.output(), /EADDRINUSE/);
  assert.doesNotMatch(server.output(), /Server running/);
});
