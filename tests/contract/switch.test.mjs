// Starts both real versions on this machine: one data folder goes from the current version to
// Blood and back, only one of them gets the folder, and Blood writes to Paperless only while it
// can prove its claim. See README.md here.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { startArchive } from './archive.mjs';
import { FAKE_KEY, FAKE_MODEL, filing, startFakeAi } from './fake-ai.mjs';
import { access, paperless, paperlessToken, reset, tagNames, upload } from './paperless.mjs';

const ROOT = path.resolve(import.meta.dirname, '../..');
const BLOOD = process.env.CONTRACT_BLOOD_BIN || path.join(ROOT, 'blood/target/tagvico');
const PAPERLESS = process.env.CONTRACT_PAPERLESS_URL || 'http://localhost:4311';
const PORT = 4320;
const OWNER = { username: 'switch-owner', password: 'switch password 1' };
const PROMPT = 'It\'s "quoted", has a # and a $\nand a second line \\ with a backslash';

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'tagvico-switch-'));
const running = new Set();
let ai;

/** `folder` is what TAGVICO_DATA_DIR says, or null without it. */
function start(kind, folder, port = PORT, extra = {}, cwd = ROOT) {
  const env = { ...process.env, ...extra, TAGVICO_DATA_DIR: folder, TAGVICO_AI_PORT: String(port), ALLOW_REMOTE_SETUP: 'yes', NODE_ENV: 'production', TAGVICO_TELEMETRY_ENDPOINT: '' };
  if (folder === null) delete env.TAGVICO_DATA_DIR;
  const child = kind === 'blood'
    ? spawn(BLOOD, [], { env: { ...env, TAGVICO_WEB_DIR: path.join(ROOT, 'blood/web') }, cwd })
    : spawn(process.execPath, ['scripts/start-production.js'], { env, cwd });
  const app = { kind, folder, base: `http://localhost:${port}`, log: '', child, cookie: '', connection: '' };
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (part) => { app.log += part; });
  app.ended = new Promise((resolve) => child.once('exit', (code) => { running.delete(app); resolve(code); }));
  running.add(app);
  return app;
}
async function stop(app) {
  app.child.kill('SIGTERM');
  await app.ended;
}
/** Waits for a start that has to be refused. */
async function refused(app, reason) {
  const code = await Promise.race([app.ended, new Promise((resolve) => setTimeout(resolve, 60_000, 'still running').unref())]);
  if (code === 'still running') await stop(app);
  assert.equal(code, 1, app.log);
  assert.match(app.log, reason);
}
async function until(what, seconds, check) {
  for (let i = 0; i < seconds * 4; i += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Waited ${seconds} seconds for ${what}`);
}
const health = async (app) => (await fetch(`${app.base}/health`).catch(() => null))?.json().catch(() => null);
async function up(kind, folder, port = PORT, extra = {}, cwd = ROOT) {
  // Left over from a check that failed.
  await Promise.all([...running].filter((app) => app.base === `http://localhost:${port}`).map(stop));
  const app = start(kind, folder, port, extra, cwd);
  await until(`${kind} to start`, 60, async () => (await health(app))?.backend === 'healthy').catch((error) => { throw new Error(`${error.message}\n${app.log}`); });
  return app;
}
const writes = async (app) => (await health(app))?.paperlessWrites;
const open = (app) => until('writes to open', 150, async () => (await writes(app)) === 'open').catch((error) => { throw new Error(`${error.message}\n${app.log}`); });
/** Says for Blood, as the owner, that no other Tagvico works on this Paperless. */
async function confirm(app) {
  const { onlyWriter } = await call(app, 'GET', '/api/navigation/household');
  assert.ok(onlyWriter, 'Blood asks');
  assert.equal(await writes(app), 'locked');
  await call(app, 'POST', '/api/blood/only-writer', { address: onlyWriter.address, noOtherTagvico: true });
}

/** Like a page, it sends the connection of the last answer with every change. */
async function call(app, method, route, body, expected = 200) {
  const response = await fetch(`${app.base}${route}`, {
    method, redirect: 'manual', headers: { origin: app.base, cookie: app.cookie, 'content-type': 'application/json', ...(app.connection ? { 'x-tagvico-connection': app.connection } : {}) }, body: body && JSON.stringify(body)
  });
  app.connection = response.headers.get('x-tagvico-connection') || app.connection;
  const text = await response.text();
  assert.ok(expected === 200 ? response.status < 300 : response.status === expected, `${app.kind} ${method} ${route}: ${response.status} ${text.slice(0, 300)}`);
  if (response.headers.get('set-cookie')) app.cookie = response.headers.get('set-cookie').split(';')[0];
  return response.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text;
}
async function signIn(app) {
  await call(app, 'POST', '/api/auth/login', OWNER);
  app.connection = (await call(app, 'GET', '/api/paperless-connection')).connection;
}
const setUp = async (app, baseUrl = PAPERLESS) => call(app, 'POST', '/api/setup/v3', {
  paperless: { baseUrl, token: await paperlessToken(), username: 'tagvico-e2e' },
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

/**
 * Files documents while only the tag "Invoice" is allowed. Other names wait for a person, but only
 * when Tagvico files without asking and the model is sure of the tags.
 */
async function keepsUnknownTags(app, folder) {
  const change = async (patch) => call(app, 'PATCH', '/api/settings/v3', { revision: (await call(app, 'GET', '/api/settings/v3')).revision, patch });
  const waiting = () => database(folder, (db) => db.prepare('SELECT suggested_name, document_id, status FROM tag_exceptions ORDER BY suggested_name').all().map((row) => Object.values(row)));
  const usual = { ...filing };
  const sure = { ...filing.confidence };
  const ids = [];
  const file = async (writeMode, tags, confidence = sure) => {
    await change({ automation: { writeMode } });
    Object.assign(filing, { tags, confidence });
    ids.push(await upload(`list-${app.kind}-${ids.length}`, `A letter for the list of tags, ${app.kind} number ${ids.length}.`));
    await call(app, 'POST', '/api/scan/now', {});
    return ids.at(-1);
  };
  if (!(await tagNames()).includes('Invoice')) await paperless('/tags/', { method: 'POST', body: { name: 'Invoice' } });
  await change({ tags: { controlled: true, groups: [{ id: 'finance', name: 'Finance', enabled: true, tags: ['Invoice'] }] } });
  try {
    await file('review', ['Invoice', 'Lake']);
    assert.deepEqual(waiting(), [], 'not with Review first');
    const filed = await file('automatic', ['Invoice', 'Beach']);
    assert.deepEqual(waiting(), [['Beach', filed, 'pending']]);
    assert.equal((await paperless(`/documents/${filed}/`)).tags.length, 1);
    assert.ok(!(await tagNames()).includes('Beach'));
    await file('automatic', ['River'], { ...sure, tags: 0.1 });
    assert.equal(waiting().length, 1, 'not when the model is not sure of the tags');
    const unsure = await file('automatic', ['Sand'], { tags: 0.9 });
    assert.deepEqual(waiting(), [['Beach', filed, 'pending'], ['Sand', unsure, 'pending']], 'also when everything else waits');
  } finally {
    Object.assign(filing, usual);
    for (const row of (await call(app, 'GET', '/api/review-queue')).suggestions.filter((entry) => ids.includes(entry.document_id))) await call(app, 'POST', `/api/review-queue/${row.id}`, { action: 'reject' });
    await change({ automation: { writeMode: 'review' }, tags: { controlled: false, groups: [] } });
    for (const id of ids) await paperless(`/documents/${id}/`, { method: 'DELETE' });
  }
}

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

const identity = (folder) => database(folder, (db) => db.prepare('SELECT * FROM paperless_identity').all());

test('both versions make the same database', async () => {
  const folders = {};
  for (const kind of ['node', 'blood']) {
    folders[kind] = path.join(work, `fresh-${kind}`);
    await stop(await up(kind, folders[kind]));
    // No Paperless is connected yet, and that is no question.
    const [row, ...more] = identity(folders[kind]);
    assert.deepEqual([row.id, row.address, more], [1, '', []]);
    assert.match(row.connection, /^[0-9a-f]{32}$/);
  }
  assert.deepEqual(layout(folders.blood), layout(folders.node));
  assert.notEqual(identity(folders.blood)[0].connection, identity(folders.node)[0].connection);
  // What one made, the other takes as it is.
  for (const [kind, other] of [['node', 'blood'], ['blood', 'node']]) {
    const [made] = identity(folders[kind]);
    const app = await up(other, folders[kind]);
    await setUp(app);
    await signIn(app);
    assert.deepEqual(await call(app, 'GET', '/api/paperless-connection'), { status: 'ok', configured: PAPERLESS, stored: PAPERLESS, connection: made.connection });
    await stop(app);
  }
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
    await confirm(app);
    await open(app);
    await call(app, 'PATCH', '/api/settings/v3', { revision: view.revision, patch: { automation: { customPrompt: `${PROMPT}\nand Blood` } } });
    await call(app, 'PATCH', `/api/actions/${made.id}`, { priority: 'urgent' });
    await call(app, 'POST', `/api/actions/${made.id}/steps`, { title: 'Added by Blood' });
    await call(app, 'POST', '/api/scan/now', {});
    const [suggestion] = (await call(app, 'GET', '/api/review-queue')).suggestions;
    await call(app, 'POST', `/api/review-queue/${suggestion.id}`, { action: 'apply' });
    await call(app, 'POST', '/api/companion', { sessionId, messages: [{ id: 'm', role: 'user', parts: [{ type: 'text', text: 'Please create the tag SwitchTag' }] }] });
    await stop(app);
    assert.ok(!(await tagNames()).some((name) => name.startsWith('tagvico-blood-lease')), 'Blood takes its claim along');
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
    await keepsUnknownTags(app, data);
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
    await refused(late, /data folder/);
    assert.equal((await health(app)).backend, 'healthy', `${first} goes on`);
    await stop(app);
  }
});

/** A folder both versions can be started in, as if they were installed there. */
function installed(name) {
  const home = path.join(work, name);
  fs.mkdirSync(path.join(home, 'data'), { recursive: true });
  for (const part of ['dist', '.next', 'node_modules', 'scripts', 'public', 'views', 'package.json', 'next.config.mjs']) fs.symlinkSync(path.join(ROOT, part), path.join(home, part));
  return home;
}

test('only one version uses a data folder, however it is written', async (t) => {
  const home = installed('spelled');
  const data = path.join(home, 'data');
  fs.symlinkSync(data, path.join(work, 'a-link'));
  for (const [what, value] of Object.entries({
    'a space at the end': `${data} `, 'spaces of other kinds': `\t${data}\u00a0`, 'a slash at the end': `${data}/`, 'a relative path': './elsewhere/../data',
    'a symbolic link': path.join(work, 'a-link'), 'an empty value': '', 'no value': null
  })) {
    await t.test(what, async () => {
      for (const [first, second] of [[['node', value], ['blood', data]], [['blood', data], ['node', value]], [['blood', value], ['node', data]]]) {
        const app = await up(...first, PORT, {}, home);
        await refused(start(...second, PORT + 5, {}, home), /data folder/);
        assert.equal((await health(app)).backend, 'healthy', `${first[0]} goes on`);
        await stop(app);
      }
    });
  }
  assert.deepEqual(fs.readdirSync(home).filter((name) => /data|elsewhere/.test(name)), ['data'], 'nobody made another folder');
});

test('the folder that data/.env or .env names for the database is not shared either', async () => {
  const home = installed('moved');
  const data = path.join(home, 'data');
  const settings = path.join(data, '.env');
  const moved = path.join(home, 'database');
  fs.writeFileSync(settings, `TAGVICO_DATA_DIR=${moved}\n`);
  let app = await up('node', null, PORT, {}, home);
  assert.ok(fs.existsSync(path.join(moved, 'documents.db')), 'the current version follows it');
  // Its web process does not, so both folders are in use.
  for (const folder of [data, moved]) await refused(start('blood', folder, PORT + 5), /already uses this data folder/);
  await stop(app);
  // Blood does not follow it, and says so.
  await refused(start('blood', null, PORT + 5, {}, home), /names .*database, so the database of this installation is there/);
  app = await up('blood', moved);
  await refused(start('node', null, PORT + 5, {}, home), /is using this data folder/);
  await stop(app);

  fs.rmSync(settings);
  const web = path.join(home, 'from-next');
  fs.writeFileSync(path.join(home, '.env'), `TAGVICO_DATA_DIR=${web}\n`);
  app = await up('node', null, PORT, {}, home);
  for (const folder of [data, web]) await refused(start('blood', folder, PORT + 5), /already uses this data folder/);
  await stop(app);
  app = await up('blood', web);
  await refused(start('node', null, PORT + 5, {}, home), /is using this data folder/);
  await stop(app);
});

/** A folder with a `flock` that cannot lock, as on a system without locks. */
function noLocks() {
  const bin = fs.mkdtempSync(path.join(work, 'bin-'));
  fs.writeFileSync(path.join(bin, 'flock'), '#!/bin/sh\nexit 71\n', { mode: 0o755 });
  return { PATH: `${bin}:${process.env.PATH}` };
}

test('only one version uses a data folder, also where it cannot be locked', async () => {
  const data = path.join(work, 'no-lock');
  const sign = path.join(data, '.tagvico-no-lock');
  let app = await up('blood', data);
  assert.ok(fs.existsSync(path.join(data, '.tagvico-blood.running')));
  await refused(start('node', data, PORT + 5, noLocks()), /is using this data folder/);
  // A lock file that may only be read still locks.
  fs.chmodSync(path.join(data, '.tagvico.lock'), 0o444);
  await refused(start('node', data, PORT + 5), /is using this data folder/);
  fs.chmodSync(path.join(data, '.tagvico.lock'), 0o644);
  assert.equal((await health(app)).backend, 'healthy');
  assert.ok(!fs.existsSync(sign), 'who does not start leaves nothing');
  await stop(app);
  assert.ok(!fs.existsSync(path.join(data, '.tagvico-blood.running')));

  app = await up('node', data, PORT, noLocks());
  await refused(start('blood', data, PORT + 5), /without a lock, so nobody can tell/);
  assert.equal((await health(app)).backend, 'healthy');
  await stop(app);
  await refused(start('blood', data, PORT + 5), /delete the file \.tagvico-no-lock/);
  fs.rmSync(sign);

  // After a crash, a start with a lock clears away what is left, and one without a lock asks.
  app = await up('blood', data);
  app.child.kill('SIGKILL');
  await app.ended;
  await refused(start('node', data, PORT, noLocks()), /Make sure that the Blood version is stopped, delete/);
  await stop(await up('node', data));
  await stop(await up('node', data, PORT, noLocks()));
});

test('started at the same moment without a lock, never both go on', async () => {
  const data = path.join(work, 'race');
  await stop(await up('blood', data));
  const code = `require(${JSON.stringify(path.join(ROOT, 'scripts/single-writer.js'))}); process.stdin.once('data', () => {
    try { require(${JSON.stringify(path.join(ROOT, 'scripts/single-writer.js'))}).lockFolder(${JSON.stringify(data)}, { warn() {} }); console.log('starts'); } catch { console.log('refuses'); } process.exit(); });
    console.log('ready');`;
  const seen = {};
  for (let i = 0; i < 120; i += 1) {
    for (const name of ['.tagvico-no-lock', '.tagvico-blood.running']) fs.rmSync(path.join(data, name), { force: true });
    const node = spawn(process.execPath, ['-e', code], { env: { ...process.env, ...noLocks() } });
    let said = '';
    node.stdout.on('data', (part) => { said += part; });
    await until('the current version', 10, () => said.includes('ready'));
    // Both need a few milliseconds to get to the folder, so the first one starts a little earlier,
    // from 30 milliseconds for the one to 9 for the other.
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const early = 30 - (i % 40);
    const done = new Promise((resolve) => node.once('exit', resolve));
    if (early > 0) { node.stdin.write('go'); await wait(early); }
    const blood = start('blood', data, PORT + 5);
    if (early <= 0) { await wait(-early); node.stdin.write('go'); }
    await done;
    const starts = said.includes('starts');
    await until('Blood', 20, async () => /Listening|cannot start/.test(blood.log));
    const both = `${starts ? 'node' : '-'} ${/Listening/.test(blood.log) ? 'blood' : '-'}`;
    seen[both] = (seen[both] || 0) + 1;
    if (/Listening/.test(blood.log)) await stop(blood); else await blood.ended;
  }
  assert.ok(!seen['node blood'], JSON.stringify(seen));
  assert.ok(seen['node -'] && seen['- blood'], `every winner was there: ${JSON.stringify(seen)}`);
});

test('a question about the Paperless is the same one in both versions, and one answer counts for both', async (t) => {
  for (const [kind, other, answer] of [['node', 'blood', 'different'], ['blood', 'node', 'different'], ['node', 'blood', 'same'], ['blood', 'node', 'same']]) {
    await t.test(`${kind} answers "${answer}"`, async () => {
      const data = path.join(work, `lost-${kind}-${answer}`);
      fs.cpSync(path.join(work, 'shared'), data, { recursive: true });
      const [before_] = identity(data);
      const members = "SELECT COUNT(*) AS n FROM household_members WHERE paperless_user_id IS NOT NULL OR paperless_token_encrypted IS NOT NULL";
      database(data, (db) => db.exec("DELETE FROM paperless_identity; UPDATE household_members SET paperless_user_id = 5 WHERE role = 'owner'"));
      // The entry got lost. That is no first start, even at the same address.
      let app = await up(other, data);
      await signIn(app);
      const asked = await call(app, 'GET', '/api/paperless-connection');
      assert.deepEqual([asked.status, asked.stored, asked.configured], ['changed', null, PAPERLESS]);
      assert.notEqual(asked.connection, before_.connection);
      for (const [route, body] of [['/api/scan/now', {}], ['/api/history/9004/restore', {}], ['/api/ignored', { documentId: 5 }], ['/api/actions', { title: 'Never saved', paperlessDocumentId: 5 }]]) await call(app, 'POST', route, body, 409);
      await stop(app);
      const open_ = rows(data);

      app = await up(kind, data);
      await signIn(app);
      assert.deepEqual(await call(app, 'GET', '/api/paperless-connection'), asked, 'the same question');
      const reply = await call(app, 'POST', '/api/paperless-connection', { answer, stored: null, address: asked.configured, connection: asked.connection });
      const now = await call(app, 'GET', '/api/paperless-connection');
      assert.equal(now.status, 'ok');
      assert.ok(![asked.connection, before_.connection].includes(now.connection));
      await call(app, 'POST', '/api/paperless-connection', { answer: 'different', stored: null, address: asked.configured, connection: asked.connection }, 409);
      await stop(app);

      const left = rows(data);
      const records = ['history_documents', 'original_documents', 'ignored_documents', 'failed_documents', 'processed_documents', 'openai_metrics', 'action_cases', 'agent_approvals', 'companion_messages', 'ocr_queue', 'review_suggestions'];
      if (answer === 'same') {
        assert.equal(reply.copy, null);
        for (const table of records) assert.deepEqual(left[table], open_[table], table);
        assert.equal(database(data, (db) => db.prepare(members).get().n), 1);
      } else {
        for (const table of records) assert.deepEqual(left[table], [], table);
        assert.equal(database(data, (db) => db.prepare(members).get().n), 0);
        const file = path.join(data, reply.copy);
        assert.equal(fs.statSync(file).mode & 0o777, 0o600);
        const copy = path.join(work, `copy-${kind}`);
        fs.mkdirSync(copy);
        fs.copyFileSync(file, path.join(copy, 'documents.db'));
        assert.equal(database(copy, (db) => db.prepare('PRAGMA integrity_check').get().integrity_check), 'ok');
        for (const table of records) assert.deepEqual(rows(copy)[table], open_[table], `${table} in the copy`);
        const [put] = identity(copy);
        assert.equal(put.address, null);
        assert.ok(![asked.connection, before_.connection, now.connection].includes(put.connection), 'a copy that is put back gets no old pages');
      }
      assert.deepEqual(left.users, open_.users);
      assert.equal(left.household_members.length, open_.household_members.length);

      // The other version takes the answer over, and an old page is refused there too.
      app = await up(other, data);
      await signIn(app);
      assert.deepEqual(await call(app, 'GET', '/api/paperless-connection'), now);
      app.connection = asked.connection;
      await call(app, 'POST', '/api/history/9004/restore', {}, 409);
      await stop(app);
    });
  }
});

/** The saved settings, read the way the current version reads them. */
const saved = (folder) => JSON.parse(spawnSync(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(require("dotenv").parse(require("node:fs").readFileSync(process.argv[1]))))', path.join(folder, '.env')], { cwd: ROOT, encoding: 'utf8' }).stdout);
const write = (folder, values) => fs.appendFileSync(path.join(folder, '.env'), Object.entries(values).map(([name, value]) => `${name}='${value}'\n`).join(''));
const retired = (folder) => database(folder, (db) => db.prepare('SELECT * FROM retired_credentials ORDER BY digest').all().map((row) => ({ ...row })));
/** What a program gets with this API key. */
async function withKey(app, key) {
  const response = await fetch(`${app.base}/api/history?draw=1&start=0&length=1`, { headers: { 'x-api-key': key }, redirect: 'manual' });
  return [response.status, /made for the Paperless that was connected before/.test(await response.text())];
}
const WORKS = [200, false];
const REFUSED = [401, true];
/** What a bot of the current version does when it starts: the token on its list becomes the one of the profile. */
const botStarts = (folder, user) => {
  const done = spawnSync(process.execPath, ['-e', `const user = ${JSON.stringify(user)}; require('./dist/services/channelSettingsService').linkMemberToken(user); process.stdout.write('\\n' + user.paperlessToken); process.exit()`], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, TAGVICO_DATA_DIR: folder } });
  assert.equal(done.status, 0, done.stderr);
};
/** The people who have a Paperless token of their own, by number. */
const withToken = (folder) => database(folder, (db) => db.prepare('SELECT id FROM household_members WHERE paperless_token_encrypted IS NOT NULL').all().map((row) => row.id));

test('the lists of the bots follow a token that is changed in Blood', async () => {
  const data = path.join(work, 'lists');
  fs.cpSync(path.join(work, 'shared'), data, { recursive: true });
  const robins = await access('contract-robin');
  const app = await up('blood', data);
  await signIn(app);
  const robin = await call(app, 'POST', '/api/household/members', { displayName: 'Robin', role: 'adult' });
  const owner = (await call(app, 'GET', '/api/navigation/household')).members.find((member) => member.role === 'owner');
  const household = database(data, (db) => db.prepare('SELECT id FROM households').get().id);
  const entry = (id, member, token) => ({ telegramId: String(id), householdId: household, memberId: member, paperlessToken: token });
  const list = () => JSON.parse(saved(data).TELEGRAM_USERS_JSON);
  write(data, { TELEGRAM_USERS_JSON: JSON.stringify([entry(1, robin.id, 'an-old-copy'), entry(2, owner.id, 'another-old-copy'), { telegramId: '3', paperlessToken: 'by-hand' }]) });

  await call(app, 'PUT', `/api/household/members/${robin.id}/paperless`, { token: robins });
  assert.deepEqual(list().map((one) => one.paperlessToken), [robins, 'another-old-copy', 'by-hand']);
  const { revision } = await call(app, 'GET', '/api/settings/v3');
  await call(app, 'PATCH', '/api/settings/v3', { revision, patch: { paperless: { token: robins } } });
  assert.deepEqual(list().map((one) => one.paperlessToken), [robins, robins, 'by-hand'], 'the owner acts with the token of the installation');
  await call(app, 'PUT', `/api/household/members/${robin.id}/paperless`, { removeToken: true });
  assert.deepEqual(list().map((one) => one.telegramId), ['2', '3'], 'without a token there is no bot for this person');
  write(data, { DISCORD_USERS_JSON: JSON.stringify([{ ...entry(1, robin.id, robins), discordId: '4' }, { discordId: '5', token: 'by-hand' }]) });
  await call(app, 'DELETE', `/api/household/members/${robin.id}`);
  assert.deepEqual(JSON.parse(saved(data).DISCORD_USERS_JSON), [{ discordId: '5', token: 'by-hand' }]);
  await stop(app);
  await stop(await up('node', data));
  assert.deepEqual(withToken(data), []);
});

test('what was made for an earlier Paperless stays refused, whichever version comes next', async (t) => {
  const way = await startArchive(0);
  t.after(() => way.close());
  const robins = await access('contract-robin');
  for (const [kind, other] of [['node', 'blood'], ['blood', 'node']]) {
    await t.test(`${kind} connects another one, ${other} goes on`, async () => {
      const data = path.join(work, `retired-${kind}`);
      fs.cpSync(path.join(work, 'shared'), data, { recursive: true });
      const old = saved(data).API_KEY;
      assert.match(old, /^.{32,}$/);
      let app = await up(kind, data);
      await signIn(app);
      const robin = await call(app, 'POST', '/api/household/members', { displayName: 'Robin', role: 'adult' });
      const own = `/api/household/members/${robin.id}/paperless`;
      await call(app, 'PUT', own, { token: robins });
      const household = database(data, (db) => db.prepare('SELECT id FROM households').get().id);
      const user = { householdId: household, memberId: robin.id, paperlessToken: robins };
      write(data, { TELEGRAM_USERS_JSON: JSON.stringify([{ telegramId: '1', ...user }]), DISCORD_USERS_JSON: '{"222222222222222222":"token-of-a-bot"}' });
      fs.mkdirSync(path.join(data, 'thumb-cache/account'), { recursive: true });
      fs.writeFileSync(path.join(data, 'thumb-cache/account/12.img'), 'an old document');
      assert.deepEqual(await withKey(app, old), WORKS);

      const { revision } = await call(app, 'GET', '/api/settings/v3');
      await call(app, 'PATCH', '/api/settings/v3', { revision, patch: { paperless: { baseUrl: `http://localhost:${way.port}`, publicUrl: 'https://old.example' } } });
      const { stored, configured: address, connection } = await call(app, 'GET', '/api/paperless-connection');
      const { copy, apiKey, apiKeyNeeded } = await call(app, 'POST', '/api/paperless-connection', { answer: 'different', stored, address, connection });
      assert.match(apiKey, /^[0-9a-f]{64}$/);
      assert.equal(apiKeyNeeded, false);
      app.connection = (await call(app, 'GET', '/api/paperless-connection')).connection;
      await stop(app);

      const text = fs.readFileSync(path.join(data, '.env'), 'utf8');
      for (const gone of [old, robins, 'token-of-a-bot']) assert.ok(!text.includes(gone));
      const now = saved(data);
      assert.deepEqual([now.API_KEY, now.PAPERLESS_PUBLIC_URL], [apiKey, '']);
      assert.deepEqual(JSON.parse(now.TELEGRAM_USERS_JSON), [{ telegramId: '1', householdId: household, memberId: robin.id }]);
      assert.deepEqual(JSON.parse(now.DISCORD_USERS_JSON), [{ discordId: '222222222222222222' }]);
      assert.ok(!fs.existsSync(path.join(data, 'thumb-cache')));
      const list = retired(data);
      assert.equal(list.length, 4, 'the key, both tokens and the time');
      assert.ok(list.every((row) => Math.abs(row.retired_at - Date.now()) < 120_000 && /^([0-9a-f]{64}|switched)$/.test(row.digest)));

      // There and back again. Somebody even enters the old values once more.
      for (const next of [other, kind, other]) {
        app = await up(next, data);
        await signIn(app);
        assert.deepEqual([await withKey(app, old), await withKey(app, apiKey)], [REFUSED, WORKS], next);
        const view = await call(app, 'GET', '/api/settings/v3');
        assert.deepEqual(view.security.apiKey, { configured: true, retired: false, fromEnvironment: false });
        await call(app, 'PATCH', '/api/settings/v3', { revision: view.revision, patch: { security: { apiKey: old } } }, 400);
        await call(app, 'POST', '/api/scan/now', {}, 200).catch((error) => { if (next === 'node' || !/503/.test(error.message)) throw error; });
        await stop(app);
        botStarts(data, { ...user });
        assert.deepEqual(withToken(data), [], 'a bot does not bring it back');
        assert.deepEqual(retired(data), list, `${next} changes nothing about it`);
        // With the key from the container, which Tagvico cannot replace.
        app = await up(next, data, PORT, { API_KEY: old, TELEGRAM_USERS_JSON: JSON.stringify([user]) });
        await signIn(app);
        assert.deepEqual(await withKey(app, old), REFUSED);
        assert.deepEqual((await call(app, 'GET', '/api/settings/v3')).security.apiKey, { configured: true, retired: true, fromEnvironment: true });
        await stop(app);
      }
      assert.ok(!fs.readFileSync(path.join(data, '.env'), 'utf8').includes(old));

      // Entered again for the new Paperless, which accepts it, the token works again for both.
      app = await up(other, data);
      await signIn(app);
      await call(app, 'PUT', own, { token: robins });
      await stop(app);
      assert.equal(JSON.parse(saved(data).TELEGRAM_USERS_JSON)[0].paperlessToken, robins);
      assert.equal(retired(data).length, 3);
      app = await up(kind, data);
      await signIn(app);
      assert.deepEqual(withToken(data), [robin.id]);

      // The next different one, while the key comes from the container.
      await stop(app);
      app = await up(other, data, PORT, { API_KEY: old.replace(/^./, 'x'), PAPERLESS_API_URL: `${PAPERLESS}/api` });
      await signIn(app);
      const again = await call(app, 'GET', '/api/paperless-connection');
      assert.equal(again.status, 'changed');
      const reply = await call(app, 'POST', '/api/paperless-connection', { answer: 'different', stored: again.stored, address: again.configured, connection: again.connection });
      assert.deepEqual([reply.apiKey, reply.apiKeyNeeded], [null, true]);
      assert.deepEqual(await withKey(app, old.replace(/^./, 'x')), REFUSED);
      await stop(app);
      // The saved one counts again without the container's, and the other Paperless knew it too.
      app = await up(kind, data, PORT, { PAPERLESS_API_URL: `${PAPERLESS}/api` });
      assert.deepEqual(await withKey(app, apiKey), REFUSED);
      await stop(app);

      // The first copy is put back, with the settings of the Paperless that is connected now.
      const back = path.join(work, `put-back-${kind}`);
      fs.mkdirSync(back);
      fs.copyFileSync(path.join(data, copy), path.join(back, 'documents.db'));
      fs.copyFileSync(path.join(data, '.jwt-secret'), path.join(back, '.jwt-secret'));
      fs.writeFileSync(path.join(back, '.env'), fs.readFileSync(path.join(data, '.env'), 'utf8').replace(/^(API_KEY|PAPERLESS_API_URL|TELEGRAM_USERS_JSON|DISCORD_USERS_JSON)=.*\n/gm, ''));
      write(back, { API_KEY: 'key-of-the-paperless-they-leave-0001', PAPERLESS_API_URL: `${PAPERLESS}/api`, TELEGRAM_USERS_JSON: JSON.stringify([user, { telegramId: '9', paperlessToken: 'token-of-the-one-they-leave' }]) });
      assert.equal(retired(back).find((row) => row.digest === 'restored-copy')?.digest, 'restored-copy');
      app = await up(other, back);
      await signIn(app);
      assert.deepEqual(await withKey(app, 'key-of-the-paperless-they-leave-0001'), REFUSED);
      assert.deepEqual(withToken(back), [robin.id], 'the people have their own tokens again');
      await stop(app);
      assert.deepEqual(retired(back).filter((row) => row.digest.length < 64).map((row) => row.digest), ['switched']);
      assert.equal(retired(back).length, 3, 'the key and the one token nobody here has');
    });
  }
});

test('a connection that is no clear id counts for nobody', async () => {
  const data = path.join(work, 'odd');
  fs.cpSync(path.join(work, 'shared'), data, { recursive: true });
  const [{ connection }] = identity(data);
  for (const odd of ['c', connection.toUpperCase().replace(/^./, 'A'), `${connection}0`, `${connection.slice(1)} `, `${connection}\0x`]) {
    database(data, (db) => db.prepare('UPDATE paperless_identity SET connection = ?').run(odd));
    for (const kind of ['node', 'blood']) {
      const app = await up(kind, data);
      await call(app, 'POST', '/api/auth/login', OWNER);
      const state = await call(app, 'GET', '/api/paperless-connection');
      assert.equal(state.status, 'unreadable', `${kind} ${JSON.stringify(odd)}`);
      await call(app, 'POST', '/api/scan/now', {}, 503);
      await stop(app);
    }
  }
});

test('Blood does not start next to a version that is too old to lock the folder', async () => {
  const data = path.join(work, 'folder');
  const old = new DatabaseSync(path.join(data, 'documents.db'));
  old.prepare('SELECT COUNT(*) FROM ignored_documents').get();
  try {
    await refused(start('blood', data), /has the database in this data folder open/);
  } finally { old.close(); }
  await stop(await up('blood', data));
});

const claimTags = async () => (await paperless('/tags/?page_size=200')).results.filter((tag) => tag.name.startsWith('tagvico-blood-lease')).map(({ id, name, document_count }) => ({ id, name, document_count }));
const isClaim = ({ name }) => /^tagvico-blood-lease [0-9a-f]{32} \d{10}$/.test(name);

test('Blood writes only while it can prove its claim', async (t) => {
  await reset();
  // Tags that look like Blood's own, and one a crashed Blood of somebody else left behind.
  for (const name of ['tagvico-blood-lease', 'tagvico-blood-lease tax archive', `tagvico-blood-lease ${'ab'.repeat(16)} 1700000000`]) await paperless('/tags/', { method: 'POST', body: { name } });
  const others = await claimTags();
  const doc = await upload('claim-0001', 'A letter about the electricity contract, number one.');
  const ways = [await startArchive(0), await startArchive(0)];
  t.after(() => Promise.all(ways.map((way) => way.close())));
  const [way, elsewhere] = ways;
  const address = (to) => `http://localhost:${to.port}`;
  const folders = [path.join(work, 'claim-1'), path.join(work, 'claim-2')];

  const first = await up('blood', folders[0], PORT, { IGNORE_TAGS: 'Private' });
  await setUp(first, address(way));
  await signIn(first);
  const second = await up('blood', folders[1], PORT + 5);
  await setUp(second);
  await signIn(second);

  await t.test('it only reads until the owner confirmed', async () => {
    await new Promise((resolve) => setTimeout(resolve, 12_000));
    assert.equal(await writes(first), 'locked');
    assert.deepEqual(await claimTags(), others, 'it did not even make a claim');
    await call(first, 'POST', '/api/scan/now', {}, 503);
    await confirm(first);
    await open(first);
    assert.equal((await claimTags()).filter(isClaim).length, 2);
  });

  await t.test('a second Blood goes on reading', async () => {
    await confirm(second);
    await until('the second one to see the claim', 30, () => /Another Blood version/.test(second.log));
    const seen = new Set();
    for (let i = 0; i < 15; i += 1) {
      seen.add(await writes(second));
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    assert.deepEqual([...seen], ['locked']);
    assert.equal(await writes(first), 'open');
    assert.equal((await claimTags()).filter(isClaim).length, 2);
  });

  await t.test('it pauses while the claim cannot be checked, and goes on afterwards', async () => {
    way.loseAnswer = /^GET \/tags\//;
    await until('writes to pause', 45, async () => (await writes(first)) === 'locked');
    await call(first, 'POST', '/api/scan/now', {}, 503);
    way.loseAnswer = null;
    await until('writes to go on', 45, async () => (await writes(first)) === 'open');
  });

  await t.test('ignore tags hold for scans, for rescans, for the chat and for what waits for review', async () => {
    const tag = await paperless('/tags/', { method: 'POST', body: { name: 'Private' } });
    await paperless(`/documents/${doc}/`, { method: 'PATCH', body: { tags: [tag.id] } });
    assert.equal((await call(first, 'POST', '/api/scan/now', {})).stagedForReview, 0);
    await call(first, 'POST', `/api/history/${doc}/rescan`, {});
    assert.equal((await call(first, 'POST', '/api/scan/now', {})).stagedForReview, 0);
    await paperless(`/documents/${doc}/`, { method: 'PATCH', body: { tags: [] } });
    await call(first, 'POST', `/api/history/${doc}/rescan`, {});
    assert.equal((await call(first, 'POST', '/api/scan/now', {})).stagedForReview, 1);
    const [suggestion] = (await call(first, 'GET', '/api/review-queue')).suggestions;
    // What the model gets to see when somebody asks the chat to read the document.
    const told = async () => {
      const from = ai.requests.length;
      const { sessionId } = await call(first, 'POST', '/api/companion/sessions', {});
      await call(first, 'POST', '/api/companion', { sessionId, messages: [{ id: 'm1', role: 'user', parts: [{ type: 'text', text: `Please read document ${doc}` }] }] });
      return JSON.stringify(ai.requests.slice(from));
    };
    assert.match(await told(), /electricity contract, number one/);
    await paperless(`/documents/${doc}/`, { method: 'PATCH', body: { tags: [tag.id] } });
    const hidden = await told();
    assert.ok(!hidden.includes('electricity contract, number one'), hidden);
    assert.match(hidden, /has an ignore tag/);
    await call(first, 'POST', `/api/review-queue/${suggestion.id}`, { action: 'apply' }, 409);
    assert.deepEqual([(await paperless(`/documents/${doc}/`)).title, (await paperless(`/documents/${doc}/`)).tags], ['claim-0001', [tag.id]]);
    await paperless(`/documents/${doc}/`, { method: 'PATCH', body: { tags: [] } });
  });

  await t.test('a data folder stays with its Paperless', async () => {
    const [suggestion] = (await call(first, 'GET', '/api/review-queue')).suggestions;
    const connect = async (to) => {
      const { revision } = await call(first, 'GET', '/api/settings/v3');
      await call(first, 'PATCH', '/api/settings/v3', { revision, patch: { paperless: { baseUrl: address(to) } } });
    };
    await connect(elsewhere);
    const seen = [elsewhere.seen.length, elsewhere.claims.length];
    await call(first, 'POST', `/api/review-queue/${suggestion.id}`, { action: 'apply' }, 409);
    await call(first, 'POST', '/api/scan/now', {}, 409);
    await call(first, 'POST', '/api/blood/only-writer', { address: address(elsewhere), noOtherTagvico: true }, 409);
    await until('the reason in the log', 20, () => /belong to the Paperless at/.test(first.log));
    assert.equal(await writes(first), 'locked');
    assert.equal((await call(first, 'GET', '/api/navigation/household')).onlyWriter, null);
    // The first claim was given back, so the second Blood may have been quicker.
    await stop(second);
    await connect(way);
    await open(first);
    assert.deepEqual([elsewhere.seen.slice(seen[0]), elsewhere.claims.slice(seen[1])], [[], []], 'the other archive is left alone, not even a claim');
    await call(first, 'POST', `/api/review-queue/${suggestion.id}`, { action: 'apply' });
    assert.equal((await paperless(`/documents/${doc}/`)).title, filing.title);
  });

  await t.test('names outside a fixed list of tags wait for a person', () => keepsUnknownTags(first, folders[0]));

  await t.test('it lets go of a claim that somebody put on a document', async () => {
    const [own] = (await claimTags()).filter((tag) => isClaim(tag) && !others.some((other) => other.id === tag.id));
    await paperless(`/documents/${doc}/`, { method: 'PATCH', body: { tags: [own.id] } });
    await until('writes to pause', 45, async () => (await writes(first)) === 'locked');
    await stop(first);
    assert.deepEqual((await paperless(`/documents/${doc}/`)).tags, [own.id], 'the tag stays on the document');
  });

  await t.test('a copied folder has to be confirmed again', async () => {
    const copy = path.join(work, 'claim-copy');
    fs.cpSync(folders[0], copy, { recursive: true });
    const app = await up('blood', copy);
    app.cookie = first.cookie;
    assert.ok((await call(app, 'GET', '/api/navigation/household')).onlyWriter);
    assert.equal(await writes(app), 'locked');
    await stop(app);
    // Without a clear entry whose records these are, nothing goes on.
    database(copy, (db) => db.exec("UPDATE paperless_identity SET connection = ''"));
    const lost = await up('blood', copy);
    lost.cookie = first.cookie;
    await call(lost, 'GET', '/api/actions', undefined, 503);
    assert.equal((await call(lost, 'GET', '/api/paperless-connection')).status, 'unreadable');
    await stop(lost);
  });

  assert.deepEqual((await claimTags()).filter((tag) => others.some((other) => other.id === tag.id)), others, 'nobody touched the tags of others');
});

test('the current version neither sees nor changes a claim', async () => {
  const claims = await claimTags();
  const from = path.join(work, 'shared');
  const app = await up('node', from);
  await new Promise((resolve) => setTimeout(resolve, 5000));
  await stop(app);
  assert.deepEqual(await claimTags(), claims);
  assert.ok(!/GUARD|claim/i.test(app.log), app.log);
});

test('unclear old settings mean the careful side', async (t) => {
  for (const kind of ['node', 'blood']) {
    const data = path.join(work, `careful-${kind}`);
    let app = await up(kind, data);
    await setUp(app);
    await stop(app);
    // Setup saved a choice; the old names count only without one.
    const file = path.join(data, '.env');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/^(TAGVICO_WRITE_MODE|DRY_RUN|RESTRICT_TO_EXISTING_DOCUMENT_TYPES)=.*\n/gm, ''));
    for (const [env, mode, limited] of [
      [{ DRY_RUN: 'off', RESTRICT_TO_EXISTING_DOCUMENT_TYPES: '1' }, 'automatic', true],
      [{ DRY_RUN: 'true', RESTRICT_TO_EXISTING_DOCUMENT_TYPES: 'true' }, 'review', true],
      [{ DRY_RUN: '', RESTRICT_TO_EXISTING_DOCUMENT_TYPES: 'No' }, 'review', false],
      [{ DRY_RUN: 'perhaps' }, 'review', false],
      [{ DRY_RUN: 'false', TAGVICO_WRITE_MODE: '' }, 'review', false]
    ]) {
      await t.test(`${kind} ${JSON.stringify(env)}`, async () => {
        app = await up(kind, data, PORT, env);
        try {
          await signIn(app);
          const view = await call(app, 'GET', '/api/settings/v3');
          assert.equal(view.automation.writeMode, mode);
          assert.equal(view.tags.restrictToExistingDocumentTypes, limited);
        } finally { await stop(app); }
      });
    }
  }
});
