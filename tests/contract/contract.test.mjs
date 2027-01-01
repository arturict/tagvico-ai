// The same HTTP checks for either Tagvico version: whatever answers at CONTRACT_BASE_URL.
// It needs a fresh, not yet set up Tagvico and the throwaway Paperless. See README.md here.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { startArchive } from './archive.mjs';
import { FAKE_KEY, FAKE_MODEL, filing, script, startFakeAi } from './fake-ai.mjs';
import { newTag, paperless, paperlessToken, person, reset, tagNames, upload } from './paperless.mjs';

const BASE = process.env.CONTRACT_BASE_URL || 'http://localhost:4310';
const AI_PORT = Number(process.env.CONTRACT_AI_PORT || 4399);
// This machine as Tagvico sees it; from inside a container that is another name.
const HERE = process.env.CONTRACT_APP_HOST || 'localhost';
const APP_AI = `http://${HERE}:${AI_PORT}/v1`;
// Tagvico reaches the throwaway Paperless through archive.mjs here, under two addresses.
const APP_PAPERLESS = `http://${HERE}:${AI_PORT + 1}`;
const OTHER_PAPERLESS = `http://${HERE}:${AI_PORT + 2}`;
const OWNER = { username: 'contract-owner', password: 'contract password 1' };

const { engine } = await (await fetch(`${BASE}/health`)).json();

let ai;
let archive;
let other;
let cookie = '';
/** The Paperless connection the last answer belonged to. Like a page, `call` sends it with every change. */
let connection = '';
const docs = {};

async function call(method, path, body, { headers = {}, as = cookie, raw, from = connection } = {}) {
  const response = await fetch(`${BASE}${path}`, {
    method,
    redirect: 'manual',
    headers: { ...(as ? { cookie: as, origin: BASE } : {}), ...(from && method !== 'GET' ? { 'x-tagvico-connection': from } : {}), ...(body !== undefined || raw !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body))
  });
  const text = await response.text();
  connection = response.headers.get('x-tagvico-connection') || connection;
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

/**
 * The Blood version only reads until the owner confirms that no other Tagvico works on this
 * Paperless, and then checks for about a minute. The current version has no such step.
 */
async function writesOpen() {
  if (engine !== 'blood') return;
  const { data: { onlyWriter } } = await call('GET', '/api/navigation/household');
  if (onlyWriter) {
    const confirmed = await call('POST', '/api/blood/only-writer', { address: onlyWriter.address, noOtherTagvico: true });
    assert.equal(confirmed.status, 200, confirmed.text);
  }
  for (let i = 0; i < 150; i += 1) {
    if ((await call('GET', '/health')).data?.paperlessWrites === 'open') return;
    await new Promise((done) => setTimeout(done, 1000));
  }
  throw new Error('Writes to Paperless stayed locked');
}

before(async () => {
  ai = await startFakeAi(AI_PORT);
  archive = await startArchive(AI_PORT + 1);
  other = await startArchive(AI_PORT + 2);
  await reset();
  docs.apply = await upload('scan-0001', 'Contract Power Ltd. Invoice for electricity, August 2026. Total 84.20. Pay by 2026-09-01.');
  docs.reject = await upload('scan-0002', 'Contract Power Ltd. Invoice for electricity, July 2026. Total 80.10. Pay by 2026-08-01.');
});
after(() => Promise.all([ai, archive, other].map((server) => server.close())));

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

test('Blood only reads until the owner says it is the only one', { skip: engine !== 'blood' }, async () => {
  const from = [archive.writes.length, archive.claims.length];
  const scan = await call('POST', '/api/scan/now', {});
  assert.equal(scan.status, 503, scan.text);
  assert.match(scan.text, /no other Tagvico works on this Paperless/);
  const { data: { onlyWriter } } = await call('GET', '/api/navigation/household');
  assert.equal(onlyWriter.address, APP_PAPERLESS);
  const confirm = (body, options) => call('POST', '/api/blood/only-writer', body, options);
  assert.ok([401, 403].includes((await confirm({ address: APP_PAPERLESS, noOtherTagvico: true }, { as: '' })).status));
  assert.equal((await confirm({ address: APP_PAPERLESS, noOtherTagvico: true }, { headers: { origin: 'https://elsewhere.example' } })).status, 403);
  assert.equal((await confirm({ address: APP_PAPERLESS })).status, 400);
  assert.equal((await confirm({ address: APP_PAPERLESS, noOtherTagvico: 'true' })).status, 400);
  assert.equal((await confirm({ address: OTHER_PAPERLESS, noOtherTagvico: true })).status, 409);
  assert.equal((await call('GET', '/health')).data.paperlessWrites, 'locked');
  assert.deepEqual([archive.writes.slice(from[0]), archive.claims.slice(from[1])], [[], []], 'nothing was written, not even a claim');
});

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
  const list = async () => (await call('GET', '/api/history?draw=1&start=0&length=10')).data;
  let data = await list();
  // The current version asks Paperless for new names every 30 seconds only.
  for (let i = 0; i < 40 && !data.data[0].tags.length; i += 1) { await new Promise((done) => setTimeout(done, 1000)); data = await list(); }
  assert.equal(data.recordsTotal, 1);
  assert.equal(data.data[0].document_id, docs.apply);
  assert.equal(data.data[0].correspondent, filing.correspondent);
  assert.deepEqual(data.data[0].tags.map((tag) => tag.name), ['Energy']);
  const details = await call('GET', `/api/history/${docs.apply}/details`);
  assert.equal(details.data.original.title, 'scan-0001');
  assert.equal(details.data.metadata.title, filing.title);
  assert.ok(details.data.metrics.totalTokens > 0, 'the tokens of the analysis are kept');
  assert.ok((await call('GET', `/api/history/${docs.apply}/diff`)).data.diff.some((entry) => entry.field === 'title' && entry.after === filing.title));
  assert.equal((await call('GET', '/api/history/999999/diff')).status, 404);
  assert.equal((await call('POST', `/api/history/${docs.apply}/restore`, {})).status, 200);
  const document = await paperless(`/documents/${docs.apply}/`);
  assert.equal(document.title, 'scan-0001');
  assert.deepEqual(document.tags, []);
  assert.ok((await call('GET', `/api/history/${docs.apply}/details`)).data.metrics.totalTokens > 0, 'also after an undo');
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

const save = async (patch, expected = 200) => {
  const { data } = await call('GET', '/api/settings/v3');
  const saved = await call('PATCH', '/api/settings/v3', { revision: data.revision, patch });
  assert.equal(saved.status, expected, saved.text);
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

test('asks Ollama for a context that holds the whole document', async () => {
  const use = (instanceId, values) => save({ provider: { instanceId, values }, ai: { activeProviderInstanceId: instanceId, activeModelId: FAKE_MODEL } });
  const filed = async (title, text) => {
    const from = ai.requests.length;
    const id = await upload(title, text);
    const scan = await call('POST', '/api/scan/now', {});
    assert.equal(scan.data.stagedForReview, 1, scan.text);
    const row = (await call('GET', '/api/review-queue')).data.suggestions.find((entry) => entry.document_id === id);
    assert.equal(row.proposed_metadata.title, filing.title);
    assert.equal((await call('POST', `/api/review-queue/${row.id}`, { action: 'reject' })).status, 200);
    await paperless(`/documents/${id}/`, { method: 'DELETE' });
    const [{ path, body }, ...more] = ai.requests.slice(from);
    assert.deepEqual([path, more], ['/api/generate', []]);
    return body;
  };
  await use('ollama', { baseUrl: APP_AI.replace(/\/v1$/, ''), apiKey: FAKE_KEY });
  try {
    const long = await filed('ollama-long', `${'Contract Power Ltd. One line of a very long letter about electricity. '.repeat(600)}The very last words.`);
    assert.match(long.prompt, /The very last words/);
    const { num_ctx: size, num_predict: answer } = long.options;
    assert.ok(size % 8192 === 0 && size >= (long.system.length + long.prompt.length) / 3 + answer, `${size}`);
    assert.ok(answer >= 1000 && answer <= 1024, `${answer}`);
    assert.deepEqual([long.think, long.stream, long.images], [false, false, undefined]);
    assert.deepEqual(long.format.required, ['title', 'correspondent', 'tags', 'document_type', 'document_date', 'language', 'confidence']);
    const short = await filed('ollama-short', 'Contract Power Ltd. A short letter about electricity. Total 12.00.');
    assert.equal(short.options.num_ctx, size, 'another size would load the model again');
  } finally { await use('compatible', { baseUrl: APP_AI }); }
});

/* ---------- when something goes wrong ---------- */

let made = 0;
/**
 * Uploads one document, lets a scan file it, says what came of it, and cleans up. `answers`
 * changes what the model files it as; undefined takes a field out. `next` runs right
 * after the scan; `decide` gets the waiting suggestion before the document is read.
 */
async function file(answers = {}, { mode = 'automatic', during = null, answer = null, faults = {}, next = null, decide = null } = {}) {
  made += 1;
  const title = `odd-${made}`;
  const usual = { ...filing };
  await save({ automation: { writeMode: mode } });
  const id = await upload(title, `Contract Power Ltd. Letter number ${made} about electricity. Total 12.00.`);
  const from = archive.writes.length;
  try {
    Object.assign(filing, answers);
    Object.assign(script, { during, answer });
    Object.assign(archive, faults);
    const scan = await call('POST', '/api/scan/now', {});
    Object.assign(script, { during: null, answer: null });
    Object.assign(archive, { loseAnswer: null, change: null, during: null });
    await next?.();
    const waiting = (await call('GET', '/api/review-queue')).data.suggestions.find((row) => row.document_id === id);
    const decided = await decide?.(waiting, id);
    return {
      id, title, scan, waiting, decided,
      document: await paperless(`/documents/${id}/`),
      changes: archive.writes.slice(from).filter(({ what }) => what.includes(`/documents/${id}/`)),
      failure: (await call('GET', '/api/failures')).data?.rows?.find((row) => row.document_id === id)
    };
  } finally {
    Object.assign(script, { during: null, answer: null });
    Object.assign(archive, { loseAnswer: null, change: null, during: null });
    for (const key of Object.keys(filing)) delete filing[key];
    Object.assign(filing, usual);
    for (const row of (await call('GET', '/api/review-queue')).data.suggestions) await call('POST', `/api/review-queue/${row.id}`, { action: 'reject' });
    await save({ automation: { writeMode: 'review' } });
    await paperless(`/documents/${id}/`, { method: 'DELETE' });
  }
}
const nameOf = async (kind, id) => id && (await paperless(`/${kind}/${id}/`)).name;

test('sends a change once, even when the answer gets lost', async () => {
  const { changes, document, scan, failure } = await file({}, { faults: { loseAnswer: /^PATCH \/documents\// } });
  assert.equal(changes.length, 1, JSON.stringify(changes));
  assert.equal(document.title, filing.title);
  assert.equal(scan.data.processed, 1, 'the document shows that the change arrived');
  assert.equal(failure, undefined);
});

test('keeps what a person changes while the answer is lost', async () => {
  const { changes, document, waiting } = await file({}, { faults: {
    loseAnswer: /^PATCH \/documents\//,
    during: async (what) => { if (what.startsWith('PATCH /documents/')) { archive.during = null; await paperless(what.slice(6), { method: 'PATCH', body: { title: 'By hand' } }); } }
  } });
  assert.equal(changes.length, 1, JSON.stringify(changes));
  assert.equal(document.title, 'By hand');
  assert.ok(waiting, 'a person decides');
});

test('keeps what a person changes while names are created', async () => {
  const [tag, sender] = await Promise.all([paperless('/tags/', { method: 'POST', body: { name: 'By hand' } }), paperless('/correspondents/', { method: 'POST', body: { name: 'Known sender' } })]);
  let id;
  const { document } = await file({ tags: ['Made during the scan'], correspondent: 'Made during the scan' }, {
    during: async () => { id = (await paperless('/documents/?ordering=-id&page_size=1')).results[0].id; },
    faults: { during: async (what) => { if (what === 'POST /tags/') { archive.during = null; await paperless(`/documents/${id}/`, { method: 'PATCH', body: { title: 'By hand', correspondent: sender.id, tags: [tag.id] } }); } } }
  });
  assert.equal(document.title, 'By hand');
  assert.equal(document.correspondent, sender.id);
  assert.deepEqual((await Promise.all(document.tags.map((entry) => nameOf('tags', entry)))).sort(), ['By hand', 'Made during the scan']);
});

test('stops writing when Review first is chosen during the analysis', async () => {
  const { changes, document, title, waiting } = await file({}, { during: async () => { script.during = null; await save({ automation: { writeMode: 'review' } }); } });
  assert.deepEqual(changes, []);
  assert.equal(document.title, title);
  assert.ok(waiting, 'it waits for a person');
});

test('stops when another Paperless is connected during the analysis', async () => {
  const from = other.writes.length;
  const { changes, document, title, scan } = await file({}, {
    during: async () => { script.during = null; await save({ paperless: { baseUrl: OTHER_PAPERLESS } }); },
    next: async () => {
      try {
        const seen = other.seen.length;
        const { status, data } = await call('GET', '/api/paperless-connection');
        assert.deepEqual([status, data], [200, { status: 'changed', stored: APP_PAPERLESS, configured: OTHER_PAPERLESS, connection }]);
        for (const [path, body] of [['/api/scan/now', {}], [`/api/history/${docs.apply}/restore`, {}], ['/api/actions', { title: 'Never saved', paperlessDocumentId: docs.apply }]]) {
          assert.equal((await call('POST', path, body)).status, 409, path);
        }
        // Looking at local records is harmless: Blood refuses that too, the current version allows it.
        for (const path of ['/api/review-queue', '/api/actions']) assert.ok([200, 409].includes((await call('GET', path)).status), path);
        const chat = await call('POST', '/api/companion/sessions', {});
        assert.ok([201, 409].includes(chat.status), chat.text);
        assert.equal((await ask(chat.data.sessionId ?? 'none', 'How many documents do I have?')).status, 409);
        assert.equal((await call('GET', '/api/navigation/household')).status, 200);
        assert.deepEqual(other.seen.slice(seen), [], 'the other Paperless is not even read');
      } finally { await save({ paperless: { baseUrl: APP_PAPERLESS } }); }
      assert.equal((await call('GET', '/api/paperless-connection')).data.status, 'ok');
    }
  });
  assert.deepEqual([...changes, ...other.writes.slice(from)], []);
  assert.equal(document.title, title);
  assert.ok(!scan.data?.processed);
  await writesOpen();
});

test('counts an answer nobody can read as a failure', async () => {
  for (const text of ['I am sorry, I cannot help with that.', '{"title": "Half an ans', '[]', '{"error":"no data"}']) {
    const { changes, scan, failure } = await file({}, { answer: { text } });
    assert.deepEqual(changes, [], text);
    assert.equal(scan.data.failed, 1, text);
    assert.ok(failure, text);
  }
});

test('keeps keys and document text out of error messages', async () => {
  for (const status of [400, 500]) {
    const { scan, failure } = await file({}, { answer: { status, message: `Bad request with key ${FAKE_KEY} for "Contract Power Ltd. Letter number"` } });
    assert.equal(scan.data.failed, 1);
    assert.ok(failure);
    const shown = scan.text + JSON.stringify(failure);
    assert.ok(!shown.includes(FAKE_KEY), shown);
    assert.ok(!shown.includes('Contract Power'), shown);
  }
});

const apply = (row) => call('POST', `/api/review-queue/${row.id}`, { action: 'apply' });

test('asks a person about what the model is not sure of', async () => {
  const { document, waiting } = await file({ confidence: { title: 0.95, tags: 7, document_type: 'high' } });
  assert.equal(document.title, filing.title);
  assert.equal(document.correspondent, null, 'no confidence given');
  assert.equal(document.document_type, null, 'not a number');
  assert.deepEqual(document.tags, [], 'more than certain');
  const { title, correspondent, document_type, tags } = waiting.proposed_metadata;
  assert.deepEqual([title, correspondent, document_type, tags], [undefined, filing.correspondent, filing.document_type, filing.tags]);
  const later = await file({ confidence: { title: 0.95 } }, { decide: apply });
  assert.equal(later.decided.status, 200, later.decided.text);
  assert.equal(await nameOf('correspondents', later.document.correspondent), filing.correspondent);
  for (const confidence of [undefined, {}, Object.fromEntries(Object.keys(filing.confidence).map((name) => [name, 0]))]) {
    const silent = await file({ confidence });
    assert.deepEqual(silent.changes, [], JSON.stringify(confidence));
    assert.deepEqual([silent.scan.data.stagedForReview, silent.scan.data.processed], [1, 0], 'a suggestion that waits is not filed');
    assert.equal(silent.waiting.proposed_metadata.created, filing.document_date);
  }
});

test('stops when the provider refuses the key, and does not blame the document', async () => {
  const { changes, scan, failure } = await file({}, { answer: { status: 401 } });
  assert.deepEqual(changes, []);
  assert.equal(scan.status, 200, scan.text);
  assert.equal(scan.data.stopped, true);
  assert.ok(scan.data.error);
  assert.equal(failure, undefined);
});

test('keeps what the model does not mention', async () => {
  const { document } = await file({ correspondent: '', tags: [], document_type: undefined, document_date: undefined });
  assert.equal(document.title, filing.title);
  assert.equal(document.created.slice(0, 10), new Date().toLocaleDateString('sv', { timeZone: 'Europe/Zurich' }));
});

test('stores amounts and dates only when they are clear', async () => {
  const kinds = { Total: 'monetary', Paid: 'date' };
  const ids = {};
  for (const [name, data_type] of Object.entries(kinds)) ids[name] = (await paperless('/custom_fields/', { method: 'POST', body: { name, data_type } })).id;
  await save({ automation: { assignCustomFields: true }, security: { customFields: Object.entries(kinds).map(([value, data_type]) => ({ value, data_type })) } });
  const sure = { ...filing.confidence, custom_fields: 0.95 };
  for (const [total, paid, amount, day] of [
    ["CHF 1'250.40", '31.12.2026', 'CHF1250.40', '2026-12-31'],
    ['1.234,56 €', '31 December 2026', 'EUR1234.56', '2026-12-31'],
    ['1.234', '03/04/2026', undefined, undefined],
    ['125 kWh', 'August 2026', undefined, undefined],
    ['10 to 20', '2026-01-01 to 2026-02-01', undefined, undefined],
    ['USD 10 EUR 20', '03.13.2026', undefined, undefined]
  ]) {
    const { document, scan, waiting } = await file({ confidence: sure, custom_fields: { 0: { field_name: 'Total', value: total }, 1: { field_name: 'Paid', value: paid } } });
    const stored = (name) => document.custom_fields.find((field) => field.field === ids[name])?.value;
    assert.equal(document.title, filing.title, scan.text);
    assert.deepEqual([stored('Total'), stored('Paid')], [amount, day], total);
    assert.equal(waiting?.proposed_metadata.unclear?.length ?? 0, amount ? 0 : 2, 'a person sees what was unclear');
  }
  await save({ automation: { assignCustomFields: false }, security: { customFields: [] } });
  for (const id of Object.values(ids)) await paperless(`/custom_fields/${id}/`, { method: 'DELETE' });
});

test('does not work with a list it cannot read', async () => {
  const { scan, changes, waiting } = await file({}, { mode: 'review', faults: { change: (what, data) => what === 'GET /documents/' && data?.results ? { detail: 'Something else' } : undefined } });
  assert.ok(scan.status >= 500, scan.text);
  assert.deepEqual(changes, []);
  assert.equal(waiting, undefined);
});

// Clearing away local records is not in Blood; the scan of the current version accepts a short
// list, because it looks up names one by one and finds a missing document the next time.
test('keeps local records when the list of documents is short', { skip: engine === 'blood' }, async () => {
  archive.change = (what, data) => what === 'GET /documents/' && data?.results ? { ...data, results: data.results.filter(({ id }) => id !== docs.apply) } : undefined;
  try {
    assert.equal((await call('GET', '/api/reconciliation/preview')).status, 502);
    assert.equal((await call('POST', '/api/reconciliation/run', {})).status, 502);
  } finally { archive.change = null; }
  assert.equal((await call('GET', `/api/history/${docs.apply}/details`)).status, 200);
});

test('Blood stops when a list is shorter than Paperless says', { skip: engine !== 'blood' }, async () => {
  // Not the list of claims, which Blood reads every 10 seconds: a short one rightly pauses all writing until the next look.
  const claims = (url) => url.includes('tagvico-blood-lease');
  for (const list of ['/tags/', '/documents/']) {
    const { scan, changes, waiting } = await file({}, { mode: 'review', faults: { change: (what, data, url) => what === `GET ${list}` && !claims(url) && data?.results ? { ...data, count: data.count + 1, next: null } : undefined } });
    assert.ok(scan.status >= 500, `${list} ${scan.text}`);
    assert.deepEqual(changes, []);
    assert.equal(waiting, undefined);
  }
});

test('does not let guesses at once around the limit', async () => {
  const tries = await Promise.all(Array.from({ length: 15 }, () => call('POST', '/api/auth/login', { username: 'many-at-once', password: 'guess' })));
  const checked = tries.filter(({ status }) => status === 401).length;
  assert.ok(checked <= 10, `${checked} of 15 were checked`);
  assert.ok(tries.every(({ status }) => status === 401 || status === 429));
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

/* ---------- ignore tags ---------- */

const PRIVATE = 'Contract private';
const clearQueue = async () => { for (const row of (await call('GET', '/api/review-queue')).data.suggestions) await call('POST', `/api/review-queue/${row.id}`, { action: 'reject' }); };
const staged = async () => {
  const scan = await call('POST', '/api/scan/now', {});
  assert.equal(scan.status, 200, scan.text);
  return scan.data.stagedForReview;
};

test('an ignore tag counts, whoever owns it', async (t) => {
  const second = await person('contract-second');
  // Paperless takes the one without an owner only after the others.
  const tags = { theirs: await newTag(PRIVATE, second), ours: await newTag(PRIVATE), other: await newTag('Contract harmless') };
  const id = await upload('ignored-0001', 'Contract Power Ltd. A letter that is nobody\'s business.');
  const wear = (...list) => paperless(`/documents/${id}/`, { method: 'PATCH', body: { tags: list.map((tag) => tag.id) } });
  t.after(async () => {
    archive.change = null;
    await paperless(`/documents/${id}/`, { method: 'DELETE' });
    for (const tag of Object.values(tags)) await paperless(`/tags/${tag.id}/`, { method: 'DELETE' });
  });
  for (const tag of [tags.ours, tags.theirs]) {
    await wear(tag);
    assert.equal(await staged(), 0, `owner ${tag.owner}`);
  }
  await wear(tags.other);
  // The account of Tagvico may not see this tag, so it is not in any list.
  archive.change = (what, data) => what === 'GET /tags/' && data?.results?.some((tag) => tag.id === tags.other.id)
    ? { ...data, count: data.count - 1, all: data.all?.filter((one) => one !== tags.other.id), results: data.results.filter((tag) => tag.id !== tags.other.id) } : undefined;
  assert.equal(await staged(), 0, 'a tag nobody can name could be the ignore tag');
  archive.change = null;
  assert.equal(await staged(), 1);
  const [row] = (await call('GET', '/api/review-queue')).data.suggestions;

  const { data: { sessionId } } = await call('POST', '/api/companion/sessions', {});
  await ask(sessionId, `Please create an action for document ${id}`);
  const proposed = (await call('GET', '/api/approvals')).data.approvals.find((entry) => entry.payload.paperlessDocumentId === id);
  assert.ok(proposed);
  // The same tag under a new name: only its name of today counts.
  await wear(tags.other);
  await paperless(`/tags/${tags.ours.id}/`, { method: 'DELETE' });
  await paperless(`/tags/${tags.other.id}/`, { method: 'PATCH', body: { name: PRIVATE } });
  const from = archive.writes.length;
  assert.equal((await call('POST', `/api/review-queue/${row.id}`, { action: 'apply' })).status, 409);
  const approved = await call('POST', `/api/approvals/${proposed.id}`, { decision: 'approved' });
  assert.ok(approved.status >= 400, approved.text);
  assert.ok(!(await call('GET', '/api/actions')).data.cases.some((item) => item.paperlessDocumentId === id));
  assert.deepEqual(archive.writes.slice(from), []);
  await clearQueue();
});

test('a tag name that several people use stays a question in the chat', async (t) => {
  const tags = [await newTag('ContractTwice', await person('contract-second')), await newTag('ContractTwice')];
  t.after(async () => { for (const tag of tags) await paperless(`/tags/${tag.id}/`, { method: 'DELETE' }); });
  const { data: { sessionId } } = await call('POST', '/api/companion/sessions', {});
  await ask(sessionId, 'Please delete the tag ContractTwice');
  assert.equal((await call('GET', '/api/approvals')).data.approvals.filter((entry) => entry.kind === 'paperless.tag.delete').length, 0);
});

test('a trigger tag counts, whoever owns it', async (t) => {
  const tags = [await newTag('Contract go', await person('contract-second')), await newTag('Contract go')];
  const [without, first, second] = [await upload('trigger-0', 'No trigger tag on this letter.'), await upload('trigger-1', 'A letter with the trigger tag, one.'), await upload('trigger-2', 'A letter with the trigger tag, two.')];
  await paperless(`/documents/${first}/`, { method: 'PATCH', body: { tags: [tags[0].id] } });
  await paperless(`/documents/${second}/`, { method: 'PATCH', body: { tags: [tags[1].id] } });
  await save({ tags: { triggerTags: ['contract GO'] } });
  t.after(async () => {
    await save({ tags: { triggerTags: [] } });
    for (const id of [without, first, second]) await paperless(`/documents/${id}/`, { method: 'DELETE' });
    for (const tag of tags) await paperless(`/tags/${tag.id}/`, { method: 'DELETE' });
  });
  assert.equal(await staged(), 2);
  assert.deepEqual((await call('GET', '/api/review-queue')).data.suggestions.map((row) => row.document_id).sort(), [first, second].sort());
  await clearQueue();
});

/* ---------- which Paperless ---------- */

/** Changes that name a record, as an open page or a program would send them. */
const acts = ({ suggestion = 1, approval = 'none', action = 'none' } = {}) => [
  ['POST', `/api/review-queue/${suggestion}`, { action: 'apply' }],
  ['POST', `/api/approvals/${approval}`, { decision: 'approved' }],
  ['POST', `/api/history/${docs.apply}/restore`, {}],
  ['POST', `/api/history/${docs.apply}/rescan`, {}],
  ['POST', '/api/manual/update-document', { documentId: docs.apply, title: 'Saved by hand', tags: [] }],
  ['POST', '/api/manual/analyze', { id: docs.apply, content: 'x', existingTags: [] }],
  ['POST', '/api/actions', { title: 'Never saved', paperlessDocumentId: docs.reject }],
  ['PATCH', `/api/actions/${action}`, { status: 'dismissed' }],
  ['POST', `/api/actions/${action}/sync`, {}],
  ['POST', '/api/companion', { sessionId: 'none', messages: [{ id: 'm1', role: 'user', parts: [{ type: 'text', text: 'Hello' }] }] }],
  ['POST', '/api/ignored', { documentId: docs.apply, reason: 'never' }],
  ['DELETE', `/api/ignored/${docs.apply}`],
  ['POST', `/api/failures/${docs.apply}/ignore`, {}]
];
const none = 'f'.repeat(32);

test('a change says for which Paperless it was made', async () => {
  const now = connection;
  assert.match(now, /^[0-9a-f]{32}$/);
  for (const path of ['/api/review-queue', '/api/approvals', '/api/actions', '/api/history?draw=1&start=0&length=10', '/api/ignored', '/api/failures', '/api/companion/sessions']) {
    assert.equal((await call('GET', path)).headers.get('x-tagvico-connection'), now, path);
  }
  const from = [archive.writes.length, archive.seen.length, ai.requests.length];
  for (const [method, path, body] of acts()) {
    assert.equal((await call(method, path, body, { from: '' })).status, 409, `${method} ${path} without a connection`);
    assert.equal((await call(method, path, body, { from: none })).status, 409, `${method} ${path} for another one`);
    if (body) assert.equal((await call(method, path, { ...body, connection: none })).status, 409, `${method} ${path} with two different ones`);
  }
  assert.deepEqual([archive.writes.length, archive.seen.length, ai.requests.length], from, 'nothing was asked or sent');
  assert.equal((await call('GET', '/api/ignored')).data.total, 0);
  // Programs may send it in the body, and what names no record works without it.
  const added = await call('POST', '/api/ignored', { documentId: 424242, reason: 'x', connection: now }, { from: '' });
  assert.equal(added.status, 201, added.text);
  assert.equal((await call('DELETE', '/api/ignored/424242')).status, 200);
  assert.equal((await call('POST', '/api/scan/now', {}, { from: '' })).status, 200);
  assert.equal((await call('POST', '/api/scan/now', {}, { from: none })).status, 409);
  await clearQueue();
});

test('a page from before a change of the archive does nothing in the new one', async () => {
  await save({ automation: { writeMode: 'review' } });
  const letter = await upload('archive-0001', 'Contract Power Ltd. One more invoice for electricity. Total 12.00.');
  assert.ok(await staged() >= 1);
  const { data: { sessionId } } = await call('POST', '/api/companion/sessions', {});
  await ask(sessionId, 'Please create the tag FromBefore');
  const old = {
    suggestion: (await call('GET', '/api/review-queue')).data.suggestions.find((row) => row.document_id === letter).id,
    approval: (await call('GET', '/api/approvals')).data.approvals.find((entry) => entry.payload.name === 'FromBefore').id,
    action: (await call('GET', '/api/actions')).data.cases[0].id
  };
  const withKey = (key, method, path, body, options) => call(method, path, body, { as: '', from: '', headers: { 'x-api-key': key }, ...options });
  const history = '/api/history?draw=1&start=0&length=1';
  const oldKey = 'contract-key-of-the-first-paperless-0001';
  const before_ = await save({ security: { apiKey: oldKey } });
  assert.deepEqual(before_.data.security.apiKey, { configured: true, retired: false, fromEnvironment: false });
  const { data: kim } = await call('POST', '/api/household/members', { displayName: 'Kim', role: 'member' });
  const kims = `/api/household/members/${kim.id}/paperless`;
  const token = async () => ({ token: await paperlessToken() });
  const hasToken = async () => (await call('PATCH', `/api/household/members/${kim.id}`, { displayName: 'Kim' })).data.paperless_configured;
  const first = connection;
  const from = [archive.writes.length, other.writes.length];
  const quiet = () => assert.deepEqual([...archive.writes.slice(from[0]), ...other.writes.slice(from[1])], []);
  const refused = async (ids, connection_, why) => {
    for (const [method, path, body] of acts(ids)) {
      const { status, text } = await call(method, path, body, { from: connection_ });
      assert.equal(status, 409, `${why}: ${method} ${path} ${text}`);
    }
    quiet();
  };
  /** Neither asks Paperless nor saves anything. */
  const noAccess = async (why) => {
    const sent = [archive.seen.length, other.seen.length];
    assert.equal((await call('PUT', kims, await token())).status, 409, why);
    assert.equal((await call('PUT', kims, { paperlessUserId: 1 })).status, 409, why);
    assert.equal((await call('GET', '/api/paperless/users')).status, 409, why);
    assert.deepEqual([archive.seen.length, other.seen.length], sent, why);
    assert.equal(await hasToken(), false, why);
  };
  const question = async () => {
    const { data } = await call('GET', '/api/paperless-connection');
    return { stored: data.stored, address: data.configured, connection: data.connection };
  };
  const answer = (body, options) => call('POST', '/api/paperless-connection', body, options);

  assert.equal((await answer({ answer: 'different', stored: APP_PAPERLESS, address: APP_PAPERLESS, connection: first })).status, 409, 'nobody asked');
  await save({ paperless: { baseUrl: OTHER_PAPERLESS } });
  const seen = await question();
  assert.deepEqual(seen, { stored: APP_PAPERLESS, address: OTHER_PAPERLESS, connection: first });
  await refused(old, first, 'while the question is open');
  await noAccess('while the question is open');
  assert.equal((await call('POST', '/api/paperless/test', {})).data.ok, true, 'the address can be tried');
  assert.equal((await withKey(oldKey, 'POST', '/api/scan/now', {})).status, 409);
  const unnamed = await call('GET', '/api/history/filters');
  assert.equal(unnamed.status, 409, unnamed.text);
  assert.equal((await answer({ answer: 'same', ...seen }, { from: none })).status, 409, 'the page is about another question than its answer');
  assert.equal((await answer({ answer: 'yes', ...seen }, { from: none })).status, 409);
  for (const wrong of [{ stored: null }, { stored: undefined }, { stored: OTHER_PAPERLESS }, { address: APP_PAPERLESS }, { address: undefined }, { connection: none }, { connection: undefined }]) {
    assert.equal((await answer({ answer: 'same', ...seen, ...wrong })).status, 409, JSON.stringify(wrong));
  }
  for (const wrong of [undefined, '', 'yes', true]) assert.equal((await answer({ ...seen, answer: wrong })).status, 400);
  assert.ok([401, 403].includes((await answer({ answer: 'same', ...seen }, { as: '' })).status));
  assert.equal((await answer({ answer: 'same', ...seen }, { headers: { origin: 'https://elsewhere.example' } })).status, 403);
  assert.equal((await question()).connection, first, 'the question is still open');

  // The same Paperless under a new address: everything stays, but old pages do not count.
  const same = await answer({ answer: 'same', ...seen });
  assert.deepEqual([same.status, same.data], [200, { status: 'ok', copy: null, apiKey: null, apiKeyNeeded: false }]);
  const { data: settled } = await call('GET', '/api/paperless-connection');
  assert.deepEqual([settled.status, settled.stored, settled.configured], ['ok', OTHER_PAPERLESS, OTHER_PAPERLESS]);
  assert.match(settled.connection, /^[0-9a-f]{32}$/);
  assert.notEqual(settled.connection, first);
  assert.equal((await answer({ answer: 'different', ...seen })).status, 409, 'an answer that comes late');
  assert.ok((await call('GET', '/api/review-queue')).data.suggestions.some((row) => row.id === old.suggestion));
  await refused(old, first, 'after "same"');
  // Nothing was retired, and programs that know nothing of connections go on.
  assert.equal((await withKey(oldKey, 'GET', history)).status, 200);
  assert.notEqual((await withKey(oldKey, 'POST', '/api/scan/now', {})).status, 401);
  assert.notEqual((await call('POST', '/api/scan/now', {}, { from: '' })).status, 409);

  // The address changes while Paperless is being asked: the answer is about the one before.
  const aside = async (during, work) => {
    let done;
    other.during = (what) => { if (what === during) done ??= save({ paperless: { baseUrl: APP_PAPERLESS } }); return done; };
    try { return await work(); } finally {
      other.during = null;
      assert.ok(done, `${during} was asked`);
      await done;
      await save({ paperless: { baseUrl: OTHER_PAPERLESS } });
    }
  };
  for (const what of ['GET /documents/', 'GET /ui_settings/']) {
    const late = await aside(what, async () => call('PUT', kims, await token()));
    assert.equal(late.status, 409, `${what} ${late.text}`);
    assert.equal(await hasToken(), false, what);
  }
  assert.equal((await aside('GET /users/', () => call('GET', '/api/paperless/users'))).status, 409);
  assert.equal((await call('GET', '/api/paperless/users')).data.available, true);
  assert.equal((await call('PUT', kims, await token())).status, 200);
  assert.equal(await hasToken(), true);

  // A different one: a copy, and then nothing about documents is left.
  const people = (await call('GET', '/api/navigation/household')).data.members.length;
  await save({ paperless: { baseUrl: APP_PAPERLESS } });
  const again = await question();
  assert.equal(again.stored, OTHER_PAPERLESS);
  const twice = await Promise.all([answer({ answer: 'different', ...again }), answer({ answer: 'different', ...again })]);
  assert.deepEqual(twice.map(({ status }) => status).sort(), [200, 409], 'two answers at once count once');
  const { copy, apiKey: newKey, apiKeyNeeded } = twice.find(({ status }) => status === 200).data;
  assert.match(copy, /^documents\.db\.before-new-paperless-[\dTZ-]+\.bak$/);
  assert.match(newKey, /^[0-9a-f]{64}$/);
  assert.equal(apiKeyNeeded, false);
  assert.deepEqual((await call('GET', '/api/review-queue')).data.suggestions, []);
  assert.deepEqual((await call('GET', '/api/approvals')).data.approvals, []);
  assert.deepEqual((await call('GET', '/api/actions')).data.cases, []);
  assert.deepEqual((await call('GET', '/api/companion/sessions')).data.sessions.filter((entry) => entry.message_count > 0), []);
  assert.equal((await call('GET', '/api/history?draw=1&start=0&length=10')).data.recordsTotal, 0);
  assert.equal((await call('GET', '/api/navigation/household')).data.members.length, people);
  const { data: last } = await call('GET', '/api/paperless-connection');
  assert.ok(![first, settled.connection].includes(last.connection));
  await refused(old, first, 'after "different"');
  await refused(old, settled.connection, 'after "different"');
  for (const [method, path, body] of acts(old).slice(0, 3)) assert.ok((await call(method, path, body)).status >= 400, `${method} ${path}: the record is gone`);
  quiet();

  await writesOpen();
  assert.ok(await staged() >= 1);
  const { data: { suggestions } } = await call('GET', '/api/review-queue');
  assert.ok(suggestions.every((row) => Number.isSafeInteger(row.id) && row.id !== old.suggestion && row.id > 1000), 'numbers are not given twice');
  assert.equal((await paperless(`/documents/${letter}/`)).title, 'archive-0001');
  await clearQueue();

  // A workflow in the old Paperless still has the old key. It is refused, also with a session and for reading.
  for (const options of [{}, { as: cookie }]) {
    for (const [method, path, body] of [['GET', history], ['POST', '/api/scan/now', {}], ['POST', '/api/webhook/document', { document_id: docs.apply }]]) {
      const { status, data } = await withKey(oldKey, method, path, body, options);
      assert.equal(status, 401, `${method} ${path}`);
      assert.match(data.error, /made for the Paperless that was connected before/);
    }
  }
  const backTo = await save({ security: { apiKey: oldKey } }, 400);
  assert.equal(backTo.data.field, 'security.apiKey', backTo.text);
  assert.equal((await withKey(newKey, 'GET', history)).status, 200);
  const scans = await withKey(newKey, 'POST', '/api/scan/now', {});
  assert.ok(![401, 409].includes(scans.status), 'the new key needs no connection');
  for (const path of ['/api/scan/now', '/api/webhook/document']) assert.equal((await call('POST', path, { document_id: 1 }, { from: '' })).status, 409, `a page has to say for which one it means ${path}`);
  // Blood has no webhook. The current version takes only links to the connected Paperless.
  for (const [url, status] of [[`${OTHER_PAPERLESS}/documents/${docs.apply}/`, 409], [`${APP_PAPERLESS}/documents/${docs.apply}/`, 202]]) {
    const hook = await withKey(newKey, 'POST', '/api/webhook/document', { url });
    assert.equal(hook.status, engine === 'blood' ? 501 : status, hook.text);
  }
  // The people enter their tokens again, and the same one works again then.
  assert.equal(await hasToken(), false);
  assert.equal((await call('PUT', kims, await token())).status, 200);
  assert.equal(await hasToken(), true);
  assert.equal((await call('DELETE', `/api/household/members/${kim.id}`)).status, 200);
});

/* ---------- leaving ---------- */

test('signs out', async () => {
  const out = await call('POST', '/api/auth/logout');
  assert.ok([200, 303, 307].includes(out.status));
  assert.match(out.headers.get('set-cookie'), /^jwt=;/);
});
