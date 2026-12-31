// Measures a built Tagvico against an in-memory Paperless and a fake AI
// endpoint: startup, idle memory, page and API timings, and document scans.
//
//   node scripts/benchmark-runtime.mjs [--app <built checkout>] [--runs 5]
//
// Port 3001 must be free: the web build proxies to the backend there.
// Nothing leaves the machine except the app's own price-list request. Run it
// for both checkouts one after the other on an otherwise idle machine.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

const argument = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 ? process.argv[index + 1] : fallback;
};
const app = path.resolve(argument('app', '.'));
const runs = Number(argument('runs', 5));
const HISTORY_ROWS = 5000;
const SCAN_DOCUMENTS = 40;
const port = Number(argument('port', 4390));
const base = `http://127.0.0.1:${port}`;

const require = createRequire(import.meta.url);
const { startFakePaperless } = require('../tests/fixtures/fake-paperless.js');
const { startFakeAi } = require('../tests/fixtures/fake-ai.js');
const Database = createRequire(path.join(app, 'package.json'))('better-sqlite3');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const round = (value) => Math.round(value * 10) / 10;

const paperless = await startFakePaperless({ latencyMs: 5 });
const ai = await startFakeAi({ latencyMs: 20 });
for (let id = 1; id <= 300; id += 1) paperless.add('tags', { id, name: `Tag ${id}`, document_count: id });
for (let id = 1; id <= 150; id += 1) paperless.add('correspondents', { id, name: `Correspondent ${id}` });
for (let id = 1; id <= 20; id += 1) paperless.add('document_types', { id, name: `Type ${id}` });
paperless.add('custom_fields', { id: 1, name: 'Amount', data_type: 'monetary', extra_data: {} });
const content = 'Synthetic invoice for the runtime benchmark. Amount due CHF 120.50 by 2026-02-03. '.repeat(40);
for (let id = 1; id <= HISTORY_ROWS; id += 1) paperless.addDocument({ id, title: `Document ${id}`, content, tags: [1 + id % 300] });

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'tagvico-bench-'));
const dataDirectory = path.join(work, 'data');
fs.mkdirSync(dataDirectory);
let child = null;

function tree(root) {
  const parents = new Map();
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8');
      parents.set(Number(entry), Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]));
    } catch { /* gone */ }
  }
  const found = [root];
  for (let index = 0; index < found.length; index += 1) {
    for (const [pid, parent] of parents) if (parent === found[index]) found.push(pid);
  }
  return found;
}

function memory() {
  const bytes = {};
  for (const pid of tree(child.pid)) {
    try {
      const command = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ');
      const kilobytes = Number(/^Pss:\s+(\d+)/m.exec(fs.readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8'))[1]);
      const name = command.includes('dist/server.js') ? 'backend' : command.includes('next') ? 'web' : 'launcher';
      bytes[name] = (bytes[name] || 0) + kilobytes / 1024;
    } catch { /* gone */ }
  }
  return bytes;
}

async function start() {
  const began = performance.now();
  child = spawn(process.execPath, ['scripts/start-production.js'], {
    cwd: app,
    env: {
      PATH: process.env.PATH,
      HOME: work,
      NODE_ENV: 'production',
      TAGVICO_DATA_DIR: dataDirectory,
      TAGVICO_AI_PORT: String(port),
      TELEMETRY_ENABLED: 'no',
      COOKIE_SECURE_MODE: 'never',
      ALLOW_REMOTE_SETUP: 'yes'
    },
    stdio: ['ignore', fs.openSync(path.join(work, 'app.log'), 'a'), fs.openSync(path.join(work, 'app.log'), 'a')]
  });
  for (;;) {
    const response = await fetch(`${base}/health`).catch(() => null);
    if (response?.ok) return performance.now() - began;
    if (child.exitCode !== null) throw new Error(`Tagvico stopped: ${fs.readFileSync(path.join(work, 'app.log'), 'utf8').slice(-2000)}`);
    await sleep(20);
  }
}

async function stop() {
  const exited = new Promise((resolve) => child.once('exit', resolve));
  const pids = tree(child.pid);
  child.kill('SIGTERM');
  await exited;
  for (const pid of pids) {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      try { process.kill(pid, 0); await sleep(20); } catch { break; }
    }
  }
}

let cookie = '';
async function call(route, options = {}) {
  const response = await fetch(`${base}${route}`, {
    ...options,
    headers: { origin: base, cookie, ...(options.body ? { 'content-type': 'application/json' } : {}) },
    redirect: 'manual'
  });
  const text = await response.text();
  return { response, text };
}
const post = (route, body = {}) => call(route, { method: 'POST', body: JSON.stringify(body) });
const must = async (promise) => {
  const result = await promise;
  if (!result.response.ok) throw new Error(`${result.response.url}: ${result.response.status} ${result.text.slice(0, 300)}`);
  return result;
};

async function timing(route) {
  const samples = [];
  let last;
  await call(route);
  for (let index = 0; index < 15; index += 1) {
    const began = performance.now();
    last = await call(route);
    samples.push(performance.now() - began);
  }
  return { status: last.response.status, ms: round(median(samples)), text: last.text };
}

const database = (action) => {
  const db = new Database(path.join(dataDirectory, 'documents.db'));
  try { return action(db); } finally { db.close(); }
};

async function scan(processed) {
  database((db) => {
    db.prepare('DELETE FROM processed_documents WHERE document_id <= ?').run(SCAN_DOCUMENTS);
    db.prepare('DELETE FROM review_suggestions').run();
    db.prepare('DELETE FROM failed_documents').run();
  });
  const requests = paperless.requests.length;
  const calls = ai.requests.length;
  const began = performance.now();
  // The route may answer only once the scan has ended, so watch the database.
  const request = post('/api/scan/now').catch((error) => ({ error }));
  while (database((db) => db.prepare(processed).get(SCAN_DOCUMENTS).n) < SCAN_DOCUMENTS) {
    if (performance.now() - began > 180_000) throw new Error(`Scan did not finish: ${fs.readFileSync(path.join(work, 'app.log'), 'utf8').slice(-3000)}`);
    await sleep(25);
  }
  const elapsed = performance.now() - began;
  await request;
  const seen = paperless.requests.slice(requests);
  return {
    documentsPerSecond: round(SCAN_DOCUMENTS / (elapsed / 1000)),
    paperlessRequestsPerDocument: round(seen.filter((entry) => /\/documents\/\d+\/|name__/.test(entry.path + entry.search) || entry.method !== 'GET').length / SCAN_DOCUMENTS),
    paperlessListRequests: seen.filter((entry) => entry.search.includes('page=')).length,
    aiCalls: ai.requests.length - calls
  };
}

const result = { app: JSON.parse(fs.readFileSync(path.join(app, 'package.json'), 'utf8')).version, node: process.version };
try {
  result.firstStartMs = round(await start());
  await must(post('/api/setup/v3', {
    paperless: { baseUrl: paperless.url, token: paperless.token, username: 'tagvico' },
    provider: { instanceId: 'compatible', modelId: 'fake-model', values: { baseUrl: ai.url, apiKey: 'fake' } },
    account: { username: 'bench-owner', password: 'Benchmark-only-1!', confirmPassword: 'Benchmark-only-1!' }
  }));
  const login = await must(post('/api/auth/login', { username: 'bench-owner', password: 'Benchmark-only-1!' }));
  cookie = login.response.headers.get('set-cookie').split(';')[0];
  await must(call('/companion'));
  await stop();

  database((db) => db.transaction(() => {
    const history = db.prepare(`INSERT INTO history_documents (document_id, tags, title, correspondent) VALUES (?, ?, ?, ?)`);
    const processed = db.prepare('INSERT INTO processed_documents (document_id, title) VALUES (?, ?)');
    const metrics = db.prepare('INSERT INTO openai_metrics (document_id, promptTokens, completionTokens, totalTokens) VALUES (?, 1200, 80, 1280)');
    for (let id = 1; id <= HISTORY_ROWS; id += 1) {
      history.run(id, JSON.stringify([1 + id % 300]), `Document ${id}`, `Correspondent ${1 + id % 150}`);
      processed.run(id, `Document ${id}`);
      metrics.run(id);
    }
    const household = db.prepare('SELECT id, household_id FROM household_members LIMIT 1').get();
    const session = db.prepare("INSERT INTO companion_sessions (id, household_id, member_id, title) VALUES (?, ?, ?, 'Synthetic chat')");
    const message = db.prepare('INSERT INTO companion_messages (id, session_id, role, content_json) VALUES (?, ?, ?, ?)');
    const actionCase = db.prepare("INSERT INTO action_cases (id, household_id, paperless_document_id, title) VALUES (?, ?, ?, 'Synthetic case')");
    for (let index = 0; index < 200; index += 1) {
      session.run(`bench-session-${index}`, household.household_id, household.id);
      for (let turn = 0; turn < 10; turn += 1) {
        message.run(`bench-message-${index}-${turn}`, `bench-session-${index}`, turn % 2 ? 'assistant' : 'user', JSON.stringify({ parts: [{ type: 'text', text: 'Synthetic text '.repeat(20) }] }));
      }
      actionCase.run(`bench-case-${index}`, household.household_id, index + 1);
    }
  })());

  const starts = [];
  for (let index = 0; index < runs; index += 1) {
    starts.push(await start());
    if (index < runs - 1) await stop();
  }
  result.startMs = round(median(starts));
  await sleep(20_000);
  const idle = memory();
  result.idleMemoryMb = Object.fromEntries(Object.entries(idle).map(([name, value]) => [name, round(value)]));
  result.idleMemoryTotalMb = round(Object.values(idle).reduce((sum, value) => sum + value, 0));

  result.pages = {};
  for (const route of ['/login', '/companion', '/actions', '/inbox', '/documents', '/history', '/settings/providers']) {
    const { status, ms, text } = await timing(route);
    const assets = [...new Set([...text.matchAll(/(?:src|href)="(\/_next\/static\/[^"]+\.(?:js|css)[^"]*)"/g)].map((match) => match[1]))];
    let bytes = 0;
    for (const asset of assets) bytes += gzipSync(Buffer.from(await (await fetch(base + asset)).arrayBuffer())).length;
    result.pages[route] = { status, ms, htmlKb: round(gzipSync(text).length / 1024), assetsKb: round(bytes / 1024) };
  }
  result.api = {};
  for (const route of ['/api/dashboard', '/api/history?draw=1&start=0&length=25', '/api/history/filters', '/api/processing-status', '/api/actions', '/api/companion', '/api/review-queue', '/api/failures?limit=100']) {
    const { status, ms } = await timing(route);
    result.api[route] = { status, ms };
  }

  result.scanReview = await scan("SELECT COUNT(*) AS n FROM review_suggestions WHERE document_id <= ? AND status = 'pending'");
  const settings = JSON.parse((await must(call('/api/settings/v3'))).text);
  await must(call('/api/settings/v3', { method: 'PATCH', body: JSON.stringify({ revision: settings.revision, patch: { automation: { writeMode: 'automatic' } } }) }));
  await sleep(3000);
  result.scanAutomatic = await scan('SELECT COUNT(*) AS n FROM processed_documents WHERE document_id <= ?');
  const busy = memory();
  result.memoryAfterScan = Object.fromEntries(Object.entries(busy).map(([name, value]) => [name, round(value)]));
  result.memoryAfterScanMb = round(Object.values(busy).reduce((sum, value) => sum + value, 0));
  await stop();
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} catch (error) {
  process.stderr.write(`${error.stack}\nWork directory kept: ${work}\n`);
  child?.kill('SIGTERM');
  process.exitCode = 1;
} finally {
  await Promise.all([paperless.close(), ai.close()]);
  if (!process.exitCode) fs.rmSync(work, { recursive: true, force: true });
}
