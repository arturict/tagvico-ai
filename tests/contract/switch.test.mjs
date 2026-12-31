// Starts both real versions on this machine: one data folder goes from the current version to
// Blood and back, and neither starts while the other one is writing. See README.md here.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { FAKE_KEY, FAKE_MODEL, startFakeAi } from './fake-ai.mjs';
import { paperless, paperlessToken, reset, tagNames, upload } from './paperless.mjs';

const ROOT = path.resolve(import.meta.dirname, '../..');
const BLOOD = process.env.CONTRACT_BLOOD_BIN || path.join(ROOT, 'blood/target/tagvico');
const PAPERLESS = process.env.CONTRACT_PAPERLESS_URL || 'http://localhost:4311';
const PORT = 4320;
const OWNER = { username: 'switch-owner', password: 'switch password 1' };
const PROMPT = 'It\'s "quoted", has a # and a $\nand a second line \\ with a backslash';

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'tagvico-switch-'));
const running = new Set();
let ai;

function start(kind, folder, port = PORT) {
  const env = { ...process.env, TAGVICO_DATA_DIR: folder, TAGVICO_AI_PORT: String(port), ALLOW_REMOTE_SETUP: 'yes', NODE_ENV: 'production', TAGVICO_TELEMETRY_ENDPOINT: '' };
  const child = kind === 'blood'
    ? spawn(BLOOD, [], { env: { ...env, TAGVICO_WEB_DIR: path.join(ROOT, 'blood/web') }, cwd: ROOT })
    : spawn(process.execPath, ['scripts/start-production.js'], { env, cwd: ROOT });
  const app = { kind, folder, base: `http://localhost:${port}`, log: '', child, cookie: '' };
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (part) => { app.log += part; });
  app.ended = new Promise((resolve) => child.once('exit', (code) => { running.delete(app); resolve(code); }));
  running.add(app);
  return app;
}
async function stop(app) {
  app.child.kill('SIGTERM');
  await app.ended;
}
async function until(what, seconds, check) {
  for (let i = 0; i < seconds * 4; i += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Waited ${seconds} seconds for ${what}`);
}
const health = async (app) => (await fetch(`${app.base}/health`).catch(() => null))?.json().catch(() => null);
async function up(kind, folder, port) {
  const app = start(kind, folder, port);
  await until(`${kind} to start`, 60, async () => (await health(app))?.backend === 'healthy').catch((error) => { throw new Error(`${error.message}\n${app.log}`); });
  return app;
}
const open = (app) => until('writes to open', 120, async () => (await health(app)).paperlessWrites !== 'locked');

async function call(app, method, route, body) {
  const response = await fetch(`${app.base}${route}`, {
    method, redirect: 'manual', headers: { origin: app.base, cookie: app.cookie, 'content-type': 'application/json' }, body: body && JSON.stringify(body)
  });
  const text = await response.text();
  assert.ok(response.status < 300, `${app.kind} ${method} ${route}: ${response.status} ${text.slice(0, 300)}`);
  if (response.headers.get('set-cookie')) app.cookie = response.headers.get('set-cookie').split(';')[0];
  return response.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text;
}
const signIn = (app) => call(app, 'POST', '/api/auth/login', OWNER);
const setUp = async (app) => call(app, 'POST', '/api/setup/v3', {
  paperless: { baseUrl: PAPERLESS, token: await paperlessToken(), username: 'tagvico-e2e' },
  provider: { instanceId: 'compatible', modelId: FAKE_MODEL, values: { baseUrl: `http://localhost:${ai.port}/v1`, apiKey: FAKE_KEY } },
  account: { ...OWNER, confirmPassword: OWNER.password }
});

function database(folder, use) {
  const db = new DatabaseSync(path.join(folder, 'documents.db'));
  try { return use(db); } finally { db.close(); }
}
const layout = (folder) => database(folder, (db) => db.prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name").all().map((row) => `${row.type} ${row.name} ${row.sql.replace(/\s+/g, ' ')}`));
/** Every row of every table, as text, by table. */
const rows = (folder) => database(folder, (db) => Object.fromEntries(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()
  .map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all().map((row) => JSON.stringify(row)).sort()])));

/** Rows that need documents, bots or months of use to appear by themselves. */
const SEED = `
INSERT INTO failed_documents (document_id, title, failed_reason, source) VALUES (9001, 'Unlesbar – Ä', 'ocr_empty', 'ai');
INSERT INTO ignored_documents (document_id, title, reason) VALUES (9002, 'Private 🐈', 'mine');
INSERT INTO ocr_queue (document_id, title, reason) VALUES (9003, 'Old scan', 'short_content');
INSERT INTO openai_metrics (document_id, promptTokens, completionTokens, totalTokens) VALUES (9004, 100, 20, 120);
INSERT INTO processed_documents (document_id, title) VALUES (9004, 'Three years ago');
INSERT INTO history_documents (document_id, tags, title, correspondent) VALUES (9004, '[1,2]', 'Three years ago', 'O''Neill & Söhne');
INSERT INTO original_documents (document_id, title, tags, correspondent) VALUES (9004, 'scan', '[]', NULL);
INSERT INTO rescan_requests (document_id, requested_by) VALUES (9005, 'history');
INSERT INTO household_members (id, household_id, display_name, role, active) SELECT 'removed-member', id, 'Gone', 'viewer', 0 FROM households LIMIT 1;
INSERT INTO companion_sessions (id, household_id, member_id, channel, title) SELECT 'bot-session', household_id, id, 'telegram', 'From the bot' FROM household_members WHERE role='owner' LIMIT 1;
INSERT INTO companion_messages (id, session_id, role, content_json) VALUES ('bot-message', 'bot-session', 'user', '{"text":"Hallo ✓","odd":[1,null]}');`;

before(async () => {
  for (const file of [BLOOD, path.join(ROOT, 'dist/server.js'), path.join(ROOT, '.next/BUILD_ID')]) assert.ok(fs.existsSync(file), `${file} is missing; build both versions first`);
  ai = await startFakeAi(0);
  await reset();
});
after(async () => {
  await Promise.all([...running].map(stop));
  await ai.close();
  fs.rmSync(work, { recursive: true, force: true });
});

test('both versions make the same database', async () => {
  const folders = {};
  for (const kind of ['node', 'blood']) {
    folders[kind] = path.join(work, `fresh-${kind}`);
    await stop(await up(kind, folders[kind]));
  }
  assert.deepEqual(layout(folders.blood), layout(folders.node));
});

test('goes to Blood and back without losing anything', async (t) => {
  const data = path.join(work, 'shared');
  const doc = await upload('switch-0001', 'Invoice for electricity. Total 84.20.');
  let app = await up('node', data);
  await setUp(app);
  await signIn(app);
  const settings = await call(app, 'GET', '/api/settings/v3');
  await call(app, 'PATCH', '/api/settings/v3', { revision: settings.revision, patch: { automation: { customPrompt: PROMPT }, tags: { maximumPerDocument: 3 } } });
  const made = await call(app, 'POST', '/api/actions', { title: 'Made by node', paperlessDocumentId: doc });
  const { sessionId } = await call(app, 'POST', '/api/companion/sessions', {});
  await call(app, 'POST', '/api/companion', { sessionId, messages: [{ id: 'm', role: 'user', parts: [{ type: 'text', text: 'How many documents do I have?' }] }] });
  await stop(app);
  database(data, (db) => db.exec(SEED));
  const saved = { rows: rows(data), layout: layout(data), env: fs.readFileSync(path.join(data, '.env'), 'utf8'), secret: fs.readFileSync(path.join(data, '.jwt-secret'), 'utf8') };
  const cookie = app.cookie;

  await t.test('Blood changes nothing by starting and stopping', async () => {
    await stop(await up('blood', data));
    assert.deepEqual(rows(data), saved.rows);
    assert.deepEqual(layout(data), saved.layout);
    assert.equal(fs.readFileSync(path.join(data, '.env'), 'utf8'), saved.env);
    assert.equal(fs.readFileSync(path.join(data, '.jwt-secret'), 'utf8'), saved.secret);
  });

  await t.test('Blood continues where node stopped', async () => {
    app = await up('blood', data);
    app.cookie = cookie;
    assert.equal((await call(app, 'GET', '/api/actions')).cases[0].title, 'Made by node', 'the session stays valid');
    await signIn(app);
    const view = await call(app, 'GET', '/api/settings/v3');
    assert.equal(view.automation.customPrompt, PROMPT);
    assert.equal(view.tags.maximumPerDocument, 3);
    await open(app);
    await call(app, 'PATCH', '/api/settings/v3', { revision: view.revision, patch: { automation: { customPrompt: `${PROMPT}\nand Blood` } } });
    await call(app, 'PATCH', `/api/actions/${made.id}`, { priority: 'urgent' });
    await call(app, 'POST', `/api/actions/${made.id}/steps`, { title: 'Added by Blood' });
    await call(app, 'POST', '/api/scan/now', {});
    const [suggestion] = (await call(app, 'GET', '/api/review-queue')).suggestions;
    await call(app, 'POST', `/api/review-queue/${suggestion.id}`, { action: 'apply' });
    await call(app, 'POST', '/api/companion', { sessionId, messages: [{ id: 'm', role: 'user', parts: [{ type: 'text', text: 'Please create the tag SwitchTag' }] }] });
    await stop(app);
    assert.ok(!(await tagNames()).some((name) => name.startsWith('tagvico-blood-lease')), 'Blood takes its lease along');
  });

  await t.test('node continues where Blood stopped', async () => {
    app = await up('node', data);
    app.cookie = cookie;
    await call(app, 'GET', '/api/actions');
    await signIn(app);
    const view = await call(app, 'GET', '/api/settings/v3');
    assert.equal(view.automation.customPrompt, `${PROMPT}\nand Blood`);
    assert.equal(view.tags.maximumPerDocument, 3);
    assert.equal(view.ai.activeModelId, FAKE_MODEL);
    const item = await call(app, 'GET', `/api/actions/${made.id}`);
    assert.equal(item.priority, 'urgent');
    assert.deepEqual(item.steps.map((step) => step.title), ['Added by Blood']);
    const { data: list } = await call(app, 'GET', '/api/history?draw=1&start=0&length=10');
    assert.deepEqual(list.map((row) => row.document_id).sort(), [doc, 9004].sort());
    const { approvals } = await call(app, 'GET', '/api/approvals');
    await call(app, 'POST', `/api/approvals/${approvals[0].id}`, { decision: 'approved' });
    assert.ok((await tagNames()).includes('SwitchTag'), 'node carries out what was proposed in Blood');
    await call(app, 'POST', `/api/history/${doc}/restore`, {});
    assert.equal((await paperless(`/documents/${doc}/`)).title, 'switch-0001', 'node undoes what Blood filed');
    await stop(app);
  });

  const now = rows(data);
  for (const [table, before_] of Object.entries(saved.rows)) {
    // The scan worked off the request: that document does not exist.
    if (table === 'rescan_requests') continue;
    // Rows that were edited on purpose above.
    if (['action_cases', 'companion_sessions', 'household_members', 'households'].includes(table)) { assert.ok(now[table].length >= before_.length, table); continue; }
    for (const row of before_) assert.ok(now[table].includes(row), `${table} lost or changed ${row}`);
  }
  assert.deepEqual(layout(data), saved.layout);
});

test('only one version uses a data folder', async () => {
  const data = path.join(work, 'folder');
  for (const [first, second] of [['node', 'blood'], ['blood', 'node']]) {
    const app = await up(first, data);
    const late = start(second, data, PORT + 5);
    assert.equal(await late.ended, 1, late.log);
    assert.match(late.log, /data folder/);
    assert.equal((await health(app)).backend, 'healthy', `${first} goes on`);
    await stop(app);
  }
});

test('only one version uses a Paperless, even with separate folders', async (t) => {
  const folders = { node: path.join(work, 'shared'), blood: path.join(work, 'other') };
  let app = await up('blood', folders.blood);
  await setUp(app);

  await t.test('node refuses while Blood runs', async () => {
    await open(app);
    const late = start('node', folders.node, PORT + 5);
    assert.equal(await late.ended, 1, late.log);
    assert.match(late.log, /using this Paperless/);
    assert.equal((await health(app)).paperlessWrites, 'open');
    await stop(app);
  });

  await t.test('Blood stops while node runs, before it may write', async () => {
    app = await up('node', folders.node);
    const late = start('blood', folders.blood, PORT + 5);
    const seen = new Set();
    const spy = setInterval(async () => seen.add((await health(late))?.paperlessWrites), 500);
    assert.equal(await late.ended, 1, late.log);
    clearInterval(spy);
    assert.match(late.log, /current Tagvico version is running on this Paperless|Another Tagvico uses this Paperless/);
    assert.ok(!seen.has('open'), 'it never got to write');
    await stop(app);
  });
});
