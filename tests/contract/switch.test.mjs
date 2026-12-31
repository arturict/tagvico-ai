// Starts both real versions on this machine: one data folder goes from the current version to
// Blood and back, only one of them gets the folder, and Blood writes to Paperless only while it
// can prove its claim. See README.md here.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { startArchive } from './archive.mjs';
import { FAKE_KEY, FAKE_MODEL, filing, startFakeAi } from './fake-ai.mjs';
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
// What the current version only does right once #85 is merged; see contract.test.mjs.
const waits = (kind) => (kind === 'node' && process.env.CONTRACT_STRICT !== 'yes' ? 'waits for #85' : undefined);

function start(kind, folder, port = PORT, extra = {}) {
  const env = { ...process.env, ...extra, TAGVICO_DATA_DIR: folder, TAGVICO_AI_PORT: String(port), ALLOW_REMOTE_SETUP: 'yes', NODE_ENV: 'production', TAGVICO_TELEMETRY_ENDPOINT: '' };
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
async function up(kind, folder, port = PORT, extra = {}) {
  // Left over from a check that failed.
  await Promise.all([...running].filter((app) => app.base === `http://localhost:${port}`).map(stop));
  const app = start(kind, folder, port, extra);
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

async function call(app, method, route, body, expected = 200) {
  const response = await fetch(`${app.base}${route}`, {
    method, redirect: 'manual', headers: { origin: app.base, cookie: app.cookie, 'content-type': 'application/json' }, body: body && JSON.stringify(body)
  });
  const text = await response.text();
  assert.ok(expected === 200 ? response.status < 300 : response.status === expected, `${app.kind} ${method} ${route}: ${response.status} ${text.slice(0, 300)}`);
  if (response.headers.get('set-cookie')) app.cookie = response.headers.get('set-cookie').split(';')[0];
  return response.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text;
}
const signIn = (app) => call(app, 'POST', '/api/auth/login', OWNER);
const setUp = async (app, baseUrl = PAPERLESS) => call(app, 'POST', '/api/setup/v3', {
  paperless: { baseUrl, token: await paperlessToken(), username: 'tagvico-e2e' },
  provider: { instanceId: 'compatible', modelId: FAKE_MODEL, values: { baseUrl: `http://localhost:${ai.port}/v1`, apiKey: FAKE_KEY } },
  account: { ...OWNER, confirmPassword: OWNER.password }
});

function database(folder, use) {
  const db = new DatabaseSync(path.join(folder, 'documents.db'));
  try { return use(db); } finally { db.close(); }
}
// `paperless_identity` comes with #85; Blood adds it already, and older versions do not mind.
const layout = (folder) => database(folder, (db) => db.prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name != 'paperless_identity' ORDER BY name").all().map((row) => `${row.type} ${row.name} ${row.sql.replace(/\s+/g, ' ')}`));
/** Every row of every table, as text, by table. */
const rows = (folder) => database(folder, (db) => Object.fromEntries(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name != 'paperless_identity'").all()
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
  // Made at the start or when first needed, depending on the version. Where both have them, they
  // have to be the same.
  const late = /^\w+ (tag_exceptions|tag_ai_assignments|idx_tag_exceptions_pending) /;
  const [blood, node] = [layout(folders.blood), layout(folders.node)];
  const name = (line) => line.split(' ', 2).join(' ');
  const shared = (lines, others) => lines.filter((line) => !late.test(line) || others.some((other) => name(other) === name(line)));
  assert.deepEqual(shared(blood, node), shared(node, blood));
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
    const seen = elsewhere.seen.length;
    await call(first, 'POST', `/api/review-queue/${suggestion.id}`, { action: 'apply' }, 409);
    await call(first, 'POST', '/api/scan/now', {}, 409);
    await call(first, 'POST', '/api/blood/only-writer', { address: address(elsewhere), noOtherTagvico: true }, 409);
    await call(first, 'POST', '/api/paperless-connection', { answer: 'same', address: address(elsewhere) }, 501);
    await until('the reason in the log', 20, () => /belong to the Paperless at/.test(first.log));
    assert.equal(await writes(first), 'locked');
    assert.equal((await call(first, 'GET', '/api/navigation/household')).onlyWriter, null);
    // The first claim was given back, so the second Blood may have been quicker.
    await stop(second);
    await connect(way);
    await open(first);
    assert.deepEqual(elsewhere.seen.slice(seen), [], 'the other archive is left alone, not even a claim');
    await call(first, 'POST', `/api/review-queue/${suggestion.id}`, { action: 'apply' });
    assert.equal((await paperless(`/documents/${doc}/`)).title, filing.title);
  });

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
    // Without a clear answer whose records these are, nothing goes on.
    database(copy, (db) => db.exec('UPDATE paperless_identity SET generation = 0'));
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
      await t.test(`${kind} ${JSON.stringify(env)}`, { todo: waits(kind) }, async () => {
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
