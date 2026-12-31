// The same HTTP checks for either Tagvico version: whatever answers at CONTRACT_BASE_URL.
// It needs a fresh, not yet set up Tagvico and the throwaway Paperless. See README.md here.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { FAKE_KEY, FAKE_MODEL, filing, startFakeAi } from './fake-ai.mjs';
import { paperless, paperlessToken, reset, tagNames, upload } from './paperless.mjs';

const BASE = process.env.CONTRACT_BASE_URL || 'http://localhost:4310';
const AI_PORT = Number(process.env.CONTRACT_AI_PORT || 4399);
// The addresses as Tagvico sees them; inside a container these differ from the ones above.
const APP_AI = process.env.CONTRACT_APP_AI_URL || `http://localhost:${AI_PORT}/v1`;
const APP_PAPERLESS = process.env.CONTRACT_APP_PAPERLESS_URL || process.env.CONTRACT_PAPERLESS_URL || 'http://localhost:4311';
const OWNER = { username: 'contract-owner', password: 'contract password 1' };

let ai;
let cookie = '';
const docs = {};

async function call(method, path, body, { headers = {}, as = cookie, raw } = {}) {
  const response = await fetch(`${BASE}${path}`, {
    method,
    redirect: 'manual',
    headers: { ...(as ? { cookie: as, origin: BASE } : {}), ...(body !== undefined || raw !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body))
  });
  const text = await response.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* pages and streams are not JSON */ }
  return { status: response.status, headers: response.headers, text, data };
}

function setupBody(change = {}) {
  return {
    paperless: { baseUrl: APP_PAPERLESS, token: change.token ?? null, username: 'tagvico-e2e' },
    provider: { instanceId: 'compatible', modelId: FAKE_MODEL, values: { baseUrl: APP_AI, apiKey: change.key ?? FAKE_KEY } },
    account: { username: OWNER.username, password: OWNER.password, confirmPassword: change.confirm ?? OWNER.password }
  };
}

/** The current version redirects some pages with a refresh tag after the first bytes are sent. */
async function leadsTo(path, target) {
  const { status, headers, text } = await call('GET', path);
  const to = status === 307 ? new URL(headers.get('location'), BASE).pathname : text.match(/http-equiv="refresh" content="\d+;url=([^"]+)"/)?.[1];
  assert.equal(to, target, `${path} answered ${status}`);
}

/** The Blood version locks writes until it knows it is alone; the current version has no such field. */
async function writesOpen() {
  for (let i = 0; i < 150; i += 1) {
    const { data } = await call('GET', '/health');
    if (data?.paperlessWrites !== 'locked') return;
    await new Promise((done) => setTimeout(done, 1000));
  }
  throw new Error('Writes to Paperless stayed locked');
}

before(async () => {
  ai = await startFakeAi(AI_PORT);
  await reset();
  docs.apply = await upload('scan-0001', 'Contract Power Ltd. Invoice for electricity, August 2026. Total 84.20. Pay by 2026-09-01.');
  docs.reject = await upload('scan-0002', 'Contract Power Ltd. Invoice for electricity, July 2026. Total 80.10. Pay by 2026-08-01.');
});
after(() => ai.close());

/* ---------- before setup ---------- */

test('reports healthy but not configured', async () => {
  const { status, data } = await call('GET', '/health');
  assert.equal(status, 200);
  assert.equal(data.status, 'healthy');
  assert.equal(data.configured, false);
  assert.equal(data.schemaVersion, 7);
  assert.ok(data.version);
});

test('sends visitors to setup', async () => {
  await leadsTo('/companion', '/setup');
});

test('refuses a broken setup and stays open', async () => {
  const token = await paperlessToken();
  const foreign = await call('POST', '/api/setup/v3', setupBody({ token }), { headers: { origin: 'https://elsewhere.example' } });
  assert.equal(foreign.status, 403);
  assert.equal((await call('POST', '/api/setup/v3', setupBody({ token, confirm: 'another password' }))).status, 400);
  assert.equal((await call('POST', '/api/setup/v3', setupBody({ token: 'wrong-token' }))).status, 400);
  assert.equal((await call('POST', '/api/setup/v3', setupBody({ token, key: 'wrong-key' }))).status, 400);
  assert.equal((await call('GET', '/health')).data.configured, false);
});

test('sets up once', async () => {
  const done = await call('POST', '/api/setup/v3', setupBody({ token: await paperlessToken() }));
  assert.equal(done.status, 200, done.text);
  assert.equal(done.data.success, true);
  assert.equal((await call('GET', '/health')).data.configured, true);
  assert.equal((await call('POST', '/api/setup/v3', setupBody({ token: await paperlessToken() }))).status, 409);
});

/* ---------- sign-in ---------- */

test('keeps strangers out', async () => {
  await leadsTo('/inbox', '/login');
  for (const path of ['/api/actions', '/api/approvals', '/api/review-queue', '/api/settings/v3', '/api/navigation/household', '/api/companion/sessions']) {
    assert.equal((await call('GET', path)).status, 401, path);
  }
  // The current version redirects these to the sign-in page, the Blood version answers 401.
  for (const path of ['/api/history', '/api/failures', '/api/processing-status']) {
    assert.ok([302, 307, 401].includes((await call('GET', path)).status), path);
  }
  const scan = await call('POST', '/api/scan/now', {});
  assert.ok([302, 307, 401].includes(scan.status));
});

test('checks sign-in input', async () => {
  assert.equal((await call('POST', '/api/auth/login', {})).status, 400);
  assert.equal((await call('POST', '/api/auth/login', undefined, { raw: '{oops' })).status, 400);
  assert.equal((await call('POST', '/api/auth/login', { username: 'x'.repeat(101), password: 'x' })).status, 400);
  assert.equal((await call('POST', '/api/auth/login', { username: 'x', password: 'x'.repeat(200_000) })).status, 413);
  assert.equal((await call('POST', '/api/auth/login', OWNER, { headers: { origin: 'https://elsewhere.example' } })).status, 403);
  const wrong = await call('POST', '/api/auth/login', { ...OWNER, password: 'wrong password 1' });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.data.error, 'Invalid credentials');
  assert.equal(wrong.headers.get('set-cookie'), null);
});

test('signs in with a protected cookie', async () => {
  const { status, headers } = await call('POST', '/api/auth/login', OWNER);
  assert.equal(status, 200);
  const set = headers.get('set-cookie');
  assert.match(set, /^jwt=/);
  assert.match(set, /HttpOnly/i);
  assert.match(set, /SameSite=Lax/i);
  assert.match(set, /Max-Age=86400/i);
  cookie = set.split(';')[0];
  assert.equal((await call('GET', '/api/actions')).status, 200);
});

test('rejects a changed session', async () => {
  const [head, , sign] = cookie.slice(4).split('.');
  const forged = Buffer.from(JSON.stringify({ id: 1, username: OWNER.username, exp: 4_000_000_000 })).toString('base64url');
  for (const token of [`${head}.${forged}.${sign}`, `${Buffer.from('{"alg":"none"}').toString('base64url')}.${forged}.`]) {
    assert.equal((await call('GET', '/api/actions', undefined, { as: `jwt=${token}` })).status, 401);
  }
});

test('refuses signed-in changes from elsewhere', async () => {
  for (const headers of [{ origin: 'https://elsewhere.example' }, { origin: 'null' }]) {
    assert.equal((await call('POST', '/api/scan/now', {}, { headers })).status, 403);
    // The current version answers 400 when the origin is not an address at all.
    assert.ok([400, 403].includes((await call('POST', '/api/actions', { title: 'Never saved', paperlessDocumentId: docs.apply }, { headers })).status));
  }
  const silent = await fetch(`${BASE}/api/scan/now`, { method: 'POST', headers: { cookie } });
  assert.equal(silent.status, 403, 'no origin at all');
});

test('stops guessing after ten tries', async () => {
  const guess = () => call('POST', '/api/auth/login', { username: 'nobody-here', password: 'guess' });
  for (let i = 0; i < 10; i += 1) assert.equal((await guess()).status, 401);
  assert.equal((await guess()).status, 429);
  assert.equal((await call('POST', '/api/auth/login', OWNER)).status, 200);
});

test('serves pages with protective headers', async () => {
  const page = await call('GET', '/companion');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(page.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
});

/* ---------- settings ---------- */

test('starts safe and never shows secrets', async () => {
  const { data, text } = await call('GET', '/api/settings/v3');
  assert.equal(data.automation.automaticProcessing, false);
  assert.equal(data.automation.writeMode, 'review');
  assert.equal(data.automation.scanInterval, '*/30 * * * *');
  assert.equal(data.ai.activeProviderInstanceId, 'compatible');
  assert.equal(data.ai.activeModelId, FAKE_MODEL);
  assert.equal(data.paperless.token.configured, true);
  assert.ok(!text.includes(FAKE_KEY));
  assert.ok(!text.includes(await paperlessToken()));
});

test('saves settings once per revision', async () => {
  const { data } = await call('GET', '/api/settings/v3');
  const bad = await call('PATCH', '/api/settings/v3', { revision: data.revision, patch: { automation: { scanInterval: 'sometimes' } } });
  assert.equal(bad.status, 400);
  const saved = await call('PATCH', '/api/settings/v3', { revision: data.revision, patch: { automation: { customPrompt: "It's a \"test\"\nwith lines" }, tags: { maximumPerDocument: 3 } } });
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.data.automation.customPrompt, "It's a \"test\"\nwith lines");
  assert.equal(saved.data.tags.maximumPerDocument, 3);
  const late = await call('PATCH', '/api/settings/v3', { revision: data.revision, patch: { tags: { maximumPerDocument: 4 } } });
  assert.equal(late.status, 409);
  assert.equal((await call('PATCH', '/api/settings/v3', { revision: saved.data.revision, patch: { nonsense: {} } })).status, 400);
});

test('lists models and tests Paperless', async () => {
  const { data } = await call('GET', '/api/providers/compatible/models');
  assert.deepEqual(data.models.map((model) => model.id), [FAKE_MODEL]);
  assert.equal((await call('POST', '/api/paperless/test', {})).data.ok, true);
  assert.equal((await call('POST', '/api/paperless/test', { token: 'wrong' })).data.ok, false);
});

/* ---------- scan, review, history ---------- */

test('a scan only suggests', async () => {
  await writesOpen();
  const scan = await call('POST', '/api/scan/now', {});
  assert.equal(scan.status, 200, scan.text);
  assert.equal(scan.data.stagedForReview, 2, scan.text);
  assert.equal(scan.data.failed, 0);
  const { data } = await call('GET', '/api/review-queue');
  assert.equal(data.reviewMode, true);
  assert.equal(data.canMutate, true);
  assert.deepEqual(data.suggestions.map((row) => row.document_id).sort(), [docs.apply, docs.reject].sort());
  assert.equal((await paperless(`/documents/${docs.apply}/`)).title, 'scan-0001');
  assert.ok(!(await tagNames()).includes('Energy'));
  assert.equal((await call('POST', '/api/scan/now', {})).data.stagedForReview, 0, 'a waiting document is not analysed again');
});

test('applies an accepted suggestion exactly once', async () => {
  const { data } = await call('GET', '/api/review-queue');
  const row = data.suggestions.find((entry) => entry.document_id === docs.apply);
  assert.equal((await call('POST', `/api/review-queue/${row.id}`, { action: 'maybe' })).status, 400);
  const applied = await call('POST', `/api/review-queue/${row.id}`, { action: 'apply' });
  assert.equal(applied.status, 200, applied.text);
  const document = await paperless(`/documents/${docs.apply}/`);
  assert.equal(document.title, filing.title);
  assert.equal(document.created.slice(0, 10), filing.document_date);
  assert.equal((await paperless(`/correspondents/${document.correspondent}/`)).name, filing.correspondent);
  assert.equal((await paperless(`/document_types/${document.document_type}/`)).name, filing.document_type);
  assert.deepEqual(await Promise.all(document.tags.map(async (id) => (await paperless(`/tags/${id}/`)).name)), ['Energy']);
  assert.ok((await call('POST', `/api/review-queue/${row.id}`, { action: 'apply' })).status >= 400);
});

test('leaves a rejected document alone', async () => {
  const { data } = await call('GET', '/api/review-queue');
  const row = data.suggestions.find((entry) => entry.document_id === docs.reject);
  assert.equal((await call('POST', `/api/review-queue/${row.id}`, { action: 'reject', note: 'no' })).status, 200);
  assert.equal((await paperless(`/documents/${docs.reject}/`)).title, 'scan-0002');
  assert.equal((await call('GET', '/api/review-queue')).data.suggestions.length, 0);
});

test('keeps a history and can undo', async () => {
  const { data } = await call('GET', '/api/history?draw=1&start=0&length=10');
  assert.equal(data.recordsTotal, 1);
  assert.equal(data.data[0].document_id, docs.apply);
  assert.equal(data.data[0].correspondent, filing.correspondent);
  assert.deepEqual(data.data[0].tags.map((tag) => tag.name), ['Energy']);
  const details = await call('GET', `/api/history/${docs.apply}/details`);
  assert.equal(details.data.original.title, 'scan-0001');
  assert.ok((await call('GET', `/api/history/${docs.apply}/diff`)).data.diff.some((entry) => entry.field === 'title' && entry.after === filing.title));
  assert.equal((await call('GET', '/api/history/999999/diff')).status, 404);
  assert.equal((await call('POST', `/api/history/${docs.apply}/restore`, {})).status, 200);
  const document = await paperless(`/documents/${docs.apply}/`);
  assert.equal(document.title, 'scan-0001');
  assert.deepEqual(document.tags, []);
});

test('ignores and un-ignores documents', async () => {
  assert.equal((await call('POST', '/api/ignored', { documentId: docs.reject, reason: 'private' })).status, 201);
  const { data } = await call('GET', '/api/ignored');
  assert.equal(data.total, 1);
  assert.equal(data.rows[0].document_id, docs.reject);
  assert.equal((await call('POST', `/api/history/${docs.reject}/rescan`, {})).status, 409);
  assert.equal((await call('GET', '/api/navigation/counts')).data.ignored, 1);
  assert.equal((await call('DELETE', `/api/ignored/${docs.reject}`)).data.success, true);
  assert.equal((await call('DELETE', `/api/ignored/${docs.reject}`)).status, 404);
});

const save = async (patch) => {
  const { data } = await call('GET', '/api/settings/v3');
  const saved = await call('PATCH', '/api/settings/v3', { revision: data.revision, patch });
  assert.equal(saved.status, 200, saved.text);
  return saved;
};

test('lets scripts in with the API key', async () => {
  const key = 'contract-api-key-'.padEnd(48, 'x');
  const saved = await save({ security: { apiKey: key } });
  assert.ok(!saved.text.includes(key));
  const as = (value) => call('GET', '/api/history?draw=1&start=0&length=10', undefined, { as: '', headers: { 'x-api-key': value } });
  // The current version takes a few seconds to pick up a new key.
  let status;
  for (let i = 0; i < 20 && status !== 200; i += 1) {
    if (i) await new Promise((done) => setTimeout(done, 1000));
    status = (await as(key)).status;
  }
  assert.equal(status, 200);
  assert.ok([302, 307, 401].includes((await as(`${key}x`)).status));
});

test('files without a review only when asked to', async () => {
  await save({ automation: { writeMode: 'automatic' } });
  const id = await upload('scan-0003', 'Contract Power Ltd. Invoice for electricity, June 2026. Total 70.00. Pay by 2026-07-01.');
  const scan = await call('POST', '/api/scan/now', {});
  assert.equal(scan.status, 200, scan.text);
  assert.equal((await paperless(`/documents/${id}/`)).title, filing.title);
  assert.ok(!(await call('GET', '/api/review-queue')).data.suggestions.some((row) => row.document_id === id));
  assert.equal((await paperless(`/documents/${docs.apply}/`)).title, 'scan-0001', 'nothing else was touched');
  await save({ automation: { writeMode: 'review' } });
  await paperless(`/documents/${id}/`, { method: 'DELETE' });
});

/* ---------- actions ---------- */

test('creates, changes and syncs an action', async () => {
  assert.equal((await call('POST', '/api/actions', { title: '' })).status, 400);
  const made = await call('POST', '/api/actions', { title: 'Pay the bill', paperlessDocumentId: docs.apply, priority: 'high', dueAt: '2026-09-01' });
  assert.equal(made.status, 201, made.text);
  assert.equal(made.data.title, 'Pay the bill');
  assert.equal(made.data.syncStatus, 'synced', made.data.syncError);
  assert.ok((await paperless(`/documents/${docs.apply}/`)).custom_fields.length > 0, 'the action is visible in Paperless');
  const id = made.data.id;
  const step = await call('POST', `/api/actions/${id}/steps`, { title: 'Check the amount' });
  assert.equal(step.status, 201, step.text);
  const steps = (await call('GET', `/api/actions/${id}`)).data.steps;
  assert.equal(steps.length, 1);
  assert.equal((await call('PATCH', `/api/actions/${id}/steps/${steps[0].id}`, { status: 'done' })).status, 200);
  const changed = await call('PATCH', `/api/actions/${id}`, { status: 'done' });
  assert.equal(changed.data.status, 'done');
  const { data } = await call('GET', '/api/actions');
  assert.equal(data.cases.length, 1);
  assert.equal(data.stats.done, 1);
  assert.equal((await call('GET', '/api/actions/00000000-0000-4000-8000-000000000000')).status, 404);
  assert.equal((await call('PATCH', `/api/actions/${id}`, { status: 'open' }, { headers: { origin: 'https://elsewhere.example' } })).status, 403);
});

test('shows a document thumbnail to signed-in people only', async (t) => {
  if ((await call('GET', '/health')).data.engine !== 'blood') return t.skip('the current version does not pass /thumb on from its public port');
  const image = await call('GET', `/thumb/${docs.apply}`);
  assert.equal(image.status, 200);
  assert.match(image.headers.get('content-type'), /^image\//);
  assert.equal((await call('GET', '/thumb/999999')).status, 404);
  assert.ok([302, 307, 401].includes((await call('GET', `/thumb/${docs.apply}`, undefined, { as: '' })).status));
});

/* ---------- household ---------- */

test('manages household profiles', async () => {
  const made = await call('POST', '/api/household/members', { displayName: 'Robin', role: 'adult' });
  assert.equal(made.status, 201, made.text);
  assert.equal((await call('POST', '/api/household/members', { displayName: 'robin', role: 'member' })).status, 409);
  assert.equal((await call('POST', '/api/household/members', { displayName: 'Boss', role: 'owner' })).status, 400);
  assert.equal((await call('PATCH', `/api/household/members/${made.data.id}`, { role: 'viewer' })).data.role, 'viewer');
  assert.equal((await call('PUT', `/api/household/members/${made.data.id}/paperless`, { token: 'wrong' })).status, 400);
  const linked = await call('PUT', `/api/household/members/${made.data.id}/paperless`, { token: await paperlessToken() });
  assert.equal(linked.status, 200, linked.text);
  assert.ok(!linked.text.includes(await paperlessToken()));
  const { data } = await call('GET', '/api/navigation/household');
  assert.deepEqual(data.members.map((member) => member.displayName).sort(), ['Robin', OWNER.username]);
  assert.equal((await call('DELETE', `/api/household/members/${made.data.id}`)).status, 200);
  assert.equal((await call('DELETE', `/api/household/members/${data.currentMemberId}`)).status, 400);
});

/* ---------- chat and approvals ---------- */

const ask = (sessionId, text) => call('POST', '/api/companion', { sessionId, messages: [{ id: 'm1', role: 'user', parts: [{ type: 'text', text }] }] });
const parts = (stream) => stream.split('\n').filter((line) => line.startsWith('data: {')).map((line) => JSON.parse(line.slice(6)));

test('answers with a tool and keeps the conversation', async () => {
  const { status, data } = await call('POST', '/api/companion/sessions', {});
  assert.equal(status, 201);
  const reply = await ask(data.sessionId, 'How many documents do I have?');
  assert.equal(reply.status, 200, reply.text);
  assert.match(reply.headers.get('content-type'), /text\/event-stream/);
  const events = parts(reply.text);
  assert.ok(events.some((event) => event.type === 'tool-output-available' && event.output.count === 2));
  assert.match(events.filter((event) => event.type === 'text-delta').map((event) => event.delta).join(''), /You have 2 documents/);
  const { data: list } = await call('GET', '/api/companion/sessions');
  const session = list.sessions.find((entry) => entry.id === data.sessionId);
  assert.equal(session.title, 'How many documents do I have?');
  assert.equal(session.message_count, 2);
  assert.ok(!session.preview.includes('[doc:999999]'), 'an invented source is not stored');
  assert.equal((await call('PATCH', `/api/companion/sessions/${data.sessionId}`, { title: 'Counting' })).data.title, 'Counting');
  assert.equal((await call('DELETE', `/api/companion/sessions/${data.sessionId}`)).status, 200);
  assert.equal((await ask(data.sessionId, 'Hello?')).status, 404);
});

test('changes nothing without an approval', async () => {
  const { data } = await call('POST', '/api/companion/sessions', {});
  await ask(data.sessionId, 'Please create the tag ContractYes');
  await ask(data.sessionId, 'Please create the tag ContractNo');
  assert.ok(!(await tagNames()).some((name) => name.startsWith('Contract')));
  const { data: open } = await call('GET', '/api/approvals');
  const yes = open.approvals.find((entry) => entry.payload.name === 'ContractYes');
  const no = open.approvals.find((entry) => entry.payload.name === 'ContractNo');
  assert.equal((await call('POST', `/api/approvals/${yes.id}`, { decision: 'sure' })).status, 400);
  const done = await call('POST', `/api/approvals/${yes.id}`, { decision: 'approved' });
  assert.equal(done.status, 200, done.text);
  assert.equal(done.data.status, 'executed');
  assert.equal((await call('POST', `/api/approvals/${no.id}`, { decision: 'rejected' })).data.status, 'rejected');
  assert.ok((await call('POST', `/api/approvals/${no.id}`, { decision: 'approved' })).status >= 400);
  const names = await tagNames();
  assert.ok(names.includes('ContractYes'));
  assert.ok(!names.includes('ContractNo'));
  const { data: cards } = await call('GET', `/api/companion/approvals?sessionId=${data.sessionId}`);
  assert.equal(cards.approvals.length, 2);
});

test('explains a refused AI key without showing it', async () => {
  const { data } = await call('POST', '/api/companion/sessions', {});
  const reply = await ask(data.sessionId, 'fail now');
  assert.match(reply.text, /provider rejected its credentials/);
  assert.ok(!reply.text.includes(FAKE_KEY));
});

/* ---------- leaving ---------- */

test('signs out', async () => {
  const out = await call('POST', '/api/auth/logout');
  assert.ok([200, 303, 307].includes(out.status));
  assert.match(out.headers.get('set-cookie'), /^jwt=;/);
});
