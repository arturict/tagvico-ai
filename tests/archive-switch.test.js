'use strict';

// After "a different Paperless" nothing that was set up for the old one may
// reach the new one: its workflows, programs, tokens and links. And nobody who
// never changes the Paperless notices any of it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startApp } = require('./fixtures/app');
const { startFakePaperless } = require('./fixtures/fake-paperless');

const SURE = { title: 0.99, correspondent: 0.99, tags: 0.99, document_type: 0.99, document_date: 0.99, custom_fields: 0.99 };
const ANSWER = { title: 'Filed by Tagvico', correspondent: 'Somebody Ltd', tags: ['Filed'], document_type: 'Invoice', document_date: '2026-02-03', language: 'en', custom_fields: {}, confidence: SURE };
const OLD_KEY = 'app-api-key-for-tests';
const MEMBER_TOKEN = 'paperless-access-of-a-member';
const GROUPS = { enabled: true, maximum: 2, groups: [{ id: 'types', label: 'Types', tags: ['Invoices'] }] };

/** An installation that files by itself, and a second Paperless with a document of the same number. */
async function start(t, settings = {}, options = {}) {
  const app = await startApp({ settings: { TAGVICO_WRITE_MODE: 'automatic', ...settings }, reply: () => ANSWER });
  t.after(() => app.close());
  const other = await startFakePaperless(options);
  t.after(() => other.close());
  for (const paperless of [app.paperless, other]) paperless.addDocument({ id: 1, title: 'Document 1', content: 'Invoice for the month of February.' });
  return { app, other };
}

const answer = async (app, value) => {
  const { stored, configured, connection } = (await app.call('/api/paperless-connection')).json;
  return app.call('/api/paperless-connection', { answer: value, stored, address: configured, connection });
};
async function connectDifferent(app, other) {
  app.saveSettings({ PAPERLESS_API_URL: other.apiUrl, PAPERLESS_API_TOKEN: other.token });
  const answered = await answer(app, 'different');
  assert.equal(answered.status, 200, answered.text);
  return answered.json;
}
/** Longer than the two seconds after which both processes notice saved settings. */
const noticed = () => new Promise((resolve) => setTimeout(resolve, 2_600));
/** What a workflow or a script sends that was set up once and knows nothing about connections. */
const programRequests = {
  'webhook with an id': ['/api/webhook/document', { document_id: 1 }],
  'tag groups': ['/api/tag-groups', GROUPS],
  'rescan of everything': ['/api/reset-all-documents', {}],
  scan: ['/api/scan/now', {}],
  reconciliation: ['/api/reconciliation/run', {}],
  'clear the tag cache': ['/api/settings/clear-tag-cache', {}]
};
/** A request of somebody who signed in with the password, without the connection header. */
const signedIn = async (app, [route, body]) => {
  const cookie = app.cookie;
  const response = await fetch(`${app.backendUrl}${route}`, { method: 'POST', headers: { authorization: `Bearer ${cookie.split('=')[1]}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: response.status, text: await response.text() };
};

test('nothing set up for the old Paperless reaches the new one, and the new key does', async (t) => {
  const { app, other } = await start(t, { PAPERLESS_PUBLIC_URL: 'https://old-archive.example' });
  const result = await connectDifferent(app, other);
  await noticed();

  for (const [name, [route, body]] of Object.entries({
    ...programRequests,
    'webhook with a link': ['/api/webhook/document', { url: 'https://old-archive.example/documents/1/' }]
  })) {
    const refused = await app.api(route, body, 'POST', '', OLD_KEY);
    assert.equal(refused.status, 401, `${name}: ${refused.status} ${JSON.stringify(refused.json)}`);
    assert.match(refused.json.error, /connected before/, name);
  }
  assert.equal((await app.api('/api/history', undefined, 'GET', app.connection(), OLD_KEY)).status, 401, 'the old key reads nothing either');
  for (const [name, request] of Object.entries(programRequests)) {
    assert.equal((await signedIn(app, request)).status, 409, `${name}: a password does not say which Paperless is meant`);
  }
  assert.deepEqual(other.changes(), []);
  assert.equal(app.ai.requests.length, 0);

  // The new key is in the answer and nowhere else, and it does not say "configured" for the old one.
  assert.match(result.apiKey, /^[0-9a-f]{64}$/);
  assert.equal(result.apiKeyNeeded, false);
  assert.equal(app.savedSettings().API_KEY, result.apiKey);
  const settings = await app.call('/api/settings/v3');
  assert.deepEqual(settings.json.security.apiKey, { configured: true, retired: false, fromEnvironment: false });
  assert.ok(!settings.text.includes(result.apiKey));
  assert.equal((await app.call('/api/paperless-connection')).text.includes(result.apiKey), false);
  const back = await app.call('/api/settings/v3', { revision: settings.json.revision, patch: { security: { apiKey: OLD_KEY.padEnd(32, '-') } } }, 'PATCH');
  assert.equal(back.status, 200, 'another key may be chosen');
  app.saveSettings({ API_KEY: result.apiKey });

  const webhook = (body) => app.api('/api/webhook/document', body, 'POST', '', result.apiKey);
  const elsewhere = await webhook({ url: 'https://old-archive.example/documents/1/' });
  assert.equal(elsewhere.status, 409, 'a link of the old Paperless, also with the new key');
  assert.match(elsewhere.json.error, /old-archive\.example/);
  assert.equal((await webhook({ url: 'https://old-archive.example/', document_id: 1 })).status, 409);
  assert.deepEqual(other.changes(), []);
  assert.equal((await webhook({ url: `${other.url}/documents/1/` })).status, 202);
  await app.until(() => other.document(1).title === ANSWER.title, 'the document to be filed');
  app.saveSettings({ PAPERLESS_PUBLIC_URL: 'https://new-archive.example/paperless/' });
  assert.equal((await webhook({ url: 'https://new-archive.example/paperless/documents/1/' })).status, 202);
  assert.equal((await webhook({ document_id: 1 })).status, 202);
  assert.equal((await app.api('/api/tag-groups', GROUPS, 'POST', '', result.apiKey)).status, 200);
});

test('the old key cannot be entered again in Settings', async (t) => {
  const key = 'a-key-that-somebody-chose-for-the-first-archive';
  const { app, other } = await start(t, { API_KEY: key });
  await connectDifferent(app, other);
  const { revision } = (await app.call('/api/settings/v3')).json;
  const saved = await app.call('/api/settings/v3', { revision, patch: { security: { apiKey: key } } }, 'PATCH');
  assert.equal(saved.status, 400, saved.text);
  assert.match(saved.text, /connected before/);
});

test('a key from the container environment is refused until it is changed there', async (t) => {
  const { app, other } = await start(t);
  const key = 'key-from-the-container-environment';
  await app.restart({ environment: { API_KEY: key } });
  assert.equal((await app.api('/api/scan/now', {}, 'POST', '', key)).status, 200);
  const result = await connectDifferent(app, other);
  await noticed();
  const webhook = (used) => app.api('/api/webhook/document', { document_id: 1 }, 'POST', '', used);
  assert.equal((await webhook(key)).status, 401);
  assert.deepEqual([result.apiKey, result.apiKeyNeeded], [null, true]);
  assert.equal((await webhook(OLD_KEY)).status, 401, 'the saved key it hides is no way in either');
  const settings = await app.call('/api/settings/v3');
  assert.deepEqual(settings.json.security.apiKey, { configured: true, retired: true, fromEnvironment: true });
  assert.match((await app.call('/settings/people')).text, /set a new API_KEY there/);

  await app.restart({ environment: { API_KEY: key } });
  assert.equal((await webhook(key)).status, 401, 'also after a restart');
  await app.restart();
  assert.equal((await webhook(OLD_KEY)).status, 401, 'and when the environment does not set it any more');
  assert.deepEqual(other.changes(), []);
  await app.restart({ environment: { API_KEY: 'another-key-from-the-environment' } });
  assert.equal((await webhook('another-key-from-the-environment')).status, 202);
});

test('whoever never connects a different Paperless notices nothing', async (t) => {
  const { app, other } = await start(t);
  const everythingWorks = async () => {
    // Paperless writes its public address into the link, and Tagvico uses an internal one.
    assert.equal((await app.api('/api/webhook/document', { url: 'https://paperless.example/documents/1/' }, 'POST', '', OLD_KEY)).status, 202);
    for (const [name, request] of Object.entries(programRequests)) {
      const [route, body] = request;
      assert.ok((await app.api(route, body, 'POST', '', OLD_KEY)).status < 300, `${name} with the key`);
      assert.ok((await signedIn(app, request)).status < 300, `${name} with a password`);
    }
  };
  await everythingWorks();
  // The same Paperless under a new address is no different one.
  app.saveSettings({ PAPERLESS_API_URL: other.apiUrl });
  const answered = await answer(app, 'same');
  assert.equal(answered.status, 200, answered.text);
  await noticed();
  await everythingWorks();
  assert.equal(app.savedSettings().API_KEY, OLD_KEY);
});

const ownMember = (app) => app.database((db) => db.prepare('SELECT id, paperless_user_id AS user, paperless_token_encrypted AS token FROM household_members').get());

test('while the question is open no Paperless token is checked, sent or saved', async (t) => {
  const { app, other } = await start(t, {}, { token: MEMBER_TOKEN });
  await app.call('/inbox');
  const route = () => `/api/household/members/${ownMember(app).id}/paperless`;
  assert.equal((await app.call('/api/paperless/users')).json.users.length, 1);
  app.saveSettings({ PAPERLESS_API_URL: other.apiUrl, PAPERLESS_API_TOKEN: other.token });
  await noticed();

  const saving = await app.call(route(), { token: MEMBER_TOKEN }, 'PUT');
  assert.equal(saving.status, 409, saving.text);
  assert.match(saving.json.error, /same Paperless/);
  const users = await app.call('/api/paperless/users');
  assert.equal(users.status, 409, users.text);
  assert.deepEqual(other.requests, [], 'nothing went to the new address');
  assert.deepEqual([ownMember(app).user, ownMember(app).token], [null, null]);

  // Trying the connection is how a person finds out, so it stays.
  const tried = await app.call('/api/paperless/test', { baseUrl: other.url, token: MEMBER_TOKEN });
  assert.equal(tried.json.ok, true, tried.text);

  assert.equal((await answer(app, 'different')).status, 200);
  assert.equal((await app.call(route(), { token: MEMBER_TOKEN }, 'PUT')).status, 200);
  assert.equal(ownMember(app).user, 1);
  assert.equal((await app.call('/api/paperless/users')).json.users.length, 1);
});

test('a token is not saved when the Paperless changes while it is checked', async (t) => {
  const { app, other } = await start(t);
  const slow = await startFakePaperless({ before: async (method, url) => {
    if (url.pathname === '/api/ui_settings/' && hold) await hold();
  } });
  t.after(() => slow.close());
  let hold = null;
  app.saveSettings({ PAPERLESS_API_URL: slow.apiUrl });
  await answer(app, 'same');
  await app.call('/inbox');
  hold = async () => { hold = null; app.saveSettings({ PAPERLESS_API_URL: other.apiUrl }); };
  const saving = await app.call(`/api/household/members/${ownMember(app).id}/paperless`, { token: slow.token }, 'PUT');
  assert.equal(hold, null);
  assert.equal(saving.status, 409, saving.text);
  assert.equal(ownMember(app).token, null);
  assert.deepEqual(other.requests, []);
});

test('the lists of both bots keep their people but lose the old tokens', async (t) => {
  const { app, other } = await start(t, { PAPERLESS_PUBLIC_URL: 'https://old-archive.example' }, { token: 'token-of-the-new-archive' });
  await app.call('/inbox');
  const { id: memberId } = ownMember(app);
  const householdId = app.database((db) => db.prepare('SELECT id FROM households').pluck().get());
  const person = { householdId, memberId };
  app.saveSettings({
    TELEGRAM_USERS_JSON: JSON.stringify([{ telegramId: '1001', ...person, paperlessToken: 'old-access-1' }, { telegram_id: '1002', paperless_token: 'old-access-2' }]),
    DISCORD_USERS_JSON: JSON.stringify({ '111111111111111111': 'old-access-3' })
  });
  const thumbnails = path.join(app.dataDirectory, 'thumb-cache', 'account');
  fs.mkdirSync(thumbnails, { recursive: true });
  fs.writeFileSync(path.join(thumbnails, '1.img'), 'a picture of the old archive');
  await connectDifferent(app, other);

  const saved = app.savedSettings();
  assert.ok(!/old-access/.test(JSON.stringify(saved)), 'no old token is left in the settings');
  // The owner acts with the token of the installation, which is the new one.
  assert.deepEqual(JSON.parse(saved.TELEGRAM_USERS_JSON), [{ telegramId: '1001', ...person, paperlessToken: other.token }, { telegram_id: '1002' }]);
  assert.deepEqual(JSON.parse(saved.DISCORD_USERS_JSON), [{ discordId: '111111111111111111' }]);
  assert.equal(saved.PAPERLESS_PUBLIC_URL, '', 'links would open the old archive');
  assert.equal(fs.existsSync(path.dirname(thumbnails)), false);
  const database = app.database((db) => JSON.stringify(db.prepare('SELECT * FROM retired_credentials').all()));
  assert.ok(!/old-access|app-api-key/.test(database), 'the database knows digests only');
});

test('whoever goes back with the copy does not let the workflows of the other Paperless in', async (t) => {
  const { app, other } = await start(t, {}, { token: 'token-of-the-new-archive' });
  const { copy, apiKey } = await connectDifferent(app, other);
  app.saveSettings({ PAPERLESS_API_URL: app.paperless.apiUrl, PAPERLESS_API_TOKEN: app.paperless.token });
  await app.restart({ between: () => {
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(path.join(app.dataDirectory, `documents.db${suffix}`), { force: true });
    fs.renameSync(path.join(app.dataDirectory, copy), path.join(app.dataDirectory, 'documents.db'));
  } });
  assert.equal((await app.call('/api/paperless-connection')).json.status, 'ok');
  assert.equal((await app.api('/api/webhook/document', { document_id: 1 }, 'POST', '', apiKey)).status, 401);
  assert.deepEqual(app.paperless.changes(), []);
  const settings = (await app.call('/api/settings/v3')).json;
  assert.equal(settings.security.apiKey.retired, true);
  assert.match((await app.call('/settings/people')).text, /made for an earlier Paperless/);
  const chosen = 'a-new-key-for-the-first-archive-again';
  assert.equal((await app.call('/api/settings/v3', { revision: settings.revision, patch: { security: { apiKey: chosen } } }, 'PATCH')).status, 200);
  assert.equal((await app.api('/api/webhook/document', { document_id: 1 }, 'POST', '', chosen)).status, 202);
  await app.restart();
  assert.equal((await app.api('/api/webhook/document', { document_id: 1 }, 'POST', '', chosen)).status, 202, 'only the first start retires something');
});

test('header and body of an answer have to agree', async (t) => {
  const { app, other } = await start(t);
  app.saveSettings({ PAPERLESS_API_URL: other.apiUrl });
  const { stored, configured, connection } = (await app.call('/api/paperless-connection')).json;
  for (const value of ['same', 'different']) {
    const refused = await app.call('/api/paperless-connection', { answer: value, stored, address: configured, connection }, 'POST', 'f'.repeat(32));
    assert.equal(refused.status, 409, refused.text);
  }
  assert.equal((await app.call('/api/paperless-connection')).json.status, 'changed');
  assert.equal((await app.call('/api/paperless-connection', { answer: 'same', stored, address: configured, connection }, 'POST', '')).status, 200, 'the body alone is enough');
});

test('a connection that is not 32 hex characters blocks everything', async (t) => {
  const { app } = await start(t);
  for (const damaged of ['connection-1', 'A'.repeat(32), 'a'.repeat(31), 'a'.repeat(33)]) {
    app.database((db) => db.prepare('UPDATE paperless_identity SET connection = ?').run(damaged));
    assert.equal((await app.call('/api/paperless-connection')).json.status, 'unreadable', damaged);
    assert.equal((await app.api('/api/webhook/document', { document_id: 1 })).status, 503, damaged);
    assert.equal((await app.api('/api/scan/now', {}, 'POST', '')).status, 503, damaged);
  }
  assert.deepEqual(app.paperless.changes(), []);
});
