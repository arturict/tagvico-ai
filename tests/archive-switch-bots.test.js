'use strict';

// The Telegram and Discord bots around a change of the Paperless: their lists
// hold copies of the people's Paperless tokens, and messages may wait.

const test = require('node:test');
const assert = require('node:assert/strict');
const { Client } = require('discord.js');
const { startFakePaperless } = require('./fixtures/fake-paperless');
const { startRuntime } = require('./fixtures/runtime');

const DISCORD_ID = '1'.repeat(18);
let runtime;
let archives;
let person;

/** Connects another Paperless and answers the question, as the web process does. */
async function connect(paperless, value = 'different') {
  process.env.PAPERLESS_API_URL = paperless.apiUrl;
  process.env.PAPERLESS_API_TOKEN = paperless.token;
  runtime.config.paperless.apiUrl = paperless.apiUrl;
  runtime.config.paperless.apiToken = paperless.token;
  if (value) await answer(value);
}
async function answer(value) {
  const state = runtime.load('services/paperlessConnection.js').connectionState();
  await require('../dist/services/connectionQuestion.js').answerConnectionQuestion(value, { stored: state.stored, address: state.configured, connection: state.connection });
}
const profileToken = () => {
  const encrypted = runtime.load('models/actionCenter.js').getMemberSecretRecord(person.householdId, person.memberId).paperless_token_encrypted;
  return encrypted ? runtime.load('services/secretBox.js').decryptSecret(encrypted) : null;
};
const bots = () => ({
  telegram: () => {
    const service = new (require('../dist/services/telegramBotService.js').TelegramBotService)();
    service.stopWatchingSettings = () => {};
    service.sent = [];
    service.call = async (method, body, signal) => {
      if (method === 'sendMessage') service.sent.push(body.text);
      if (method === 'getUpdates') await new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
      return {};
    };
    return service;
  },
  discord: () => {
    const service = new (require('../dist/services/discordBotService.js').DiscordBotService)();
    service.stopWatchingSettings = () => {};
    return service;
  }
});
/** What a container starts the bots with. */
function allow(token) {
  runtime.config.telegram.enabled = 'yes';
  runtime.config.telegram.botToken = `111111111:${'A'.repeat(35)}`;
  runtime.config.telegram.actionReminders = 'no';
  runtime.config.telegram.usersJson = JSON.stringify([{ telegramId: '1001', ...person, paperlessToken: token }]);
  runtime.config.discord.enabled = 'yes';
  runtime.config.discord.botToken = 'B'.repeat(60);
  runtime.config.discord.actionReminders = 'no';
  runtime.config.discord.usersJson = JSON.stringify([{ discordId: DISCORD_ID, ...person, paperlessToken: token }]);
  process.env.TELEGRAM_USERS_JSON = runtime.config.telegram.usersJson;
  process.env.DISCORD_USERS_JSON = runtime.config.discord.usersJson;
}

test.before(async () => {
  Client.prototype.login = async () => 'ok';
  runtime = await startRuntime({ env: { TELEGRAM_USERS_JSON: '[{}]', DISCORD_USERS_JSON: '[{}]' } });
  archives = [runtime.paperless, await startFakePaperless({ token: 'token-of-the-second-archive' }), await startFakePaperless({ token: 'token-of-the-third-archive' })];
  const db = runtime.documents.getDatabase();
  const userId = Number(db.prepare("INSERT INTO users (username, password) VALUES ('owner', 'hash')").run().lastInsertRowid);
  const workspace = runtime.load('models/actionCenter.js').ensureWorkspaceForUser(userId, 'owner');
  person = { householdId: workspace.id, memberId: workspace.member_id };
});
test.after(async () => {
  for (const paperless of archives.slice(1)) await paperless.close();
  await runtime.close();
});

for (const name of ['telegram', 'discord']) {
  test(`${name}: a list from the container environment does not bring a cleared token back`, async () => {
    const token = `member-access-before-${name}`;
    const now = runtime.config.paperless.apiUrl;
    const next = archives.find(({ apiUrl }) => apiUrl !== now);
    allow(token);
    const running = bots()[name]();
    running.start();
    assert.equal(profileToken(), token, 'the list fills the profile, as before');

    await connect(next, null);
    const early = bots()[name]();
    early.start();
    await early.stop();
    await answer('different');
    assert.equal(profileToken(), null);

    next.requests.length = 0;
    const restarted = bots()[name]();
    restarted.start();
    assert.equal(profileToken(), null, 'starting the bot does not bring it back');
    const user = { ...running.users.get(name === 'telegram' ? '1001' : DISCORD_ID), paperlessUrl: next.apiUrl };
    await assert.rejects(running.paperlessFor(user).getDocument(1), /connected before/, 'a bot that still holds it cannot use it');
    await running.stop();
    assert.ok(!next.requests.some(({ authorization }) => authorization.includes(token)));
    await restarted.stop();

    // A new token in the list works as ever.
    allow(next.token);
    const fresh = bots()[name]();
    fresh.start();
    assert.equal(profileToken(), next.token);
    await fresh.stop();
  });
}

test('telegram: no token is taken over while the question is open', async () => {
  const now = runtime.config.paperless.apiUrl;
  const next = archives.find(({ apiUrl }) => apiUrl !== now);
  const before = profileToken();
  await connect(next, null);
  allow('access-entered-too-early');
  const service = bots().telegram();
  service.start();
  await service.stop();
  assert.equal(profileToken(), before);
  await answer('different');
});

const message = (text, extra = {}) => ({ update_id: 1, message: { message_id: 1, date: Math.floor(Date.now() / 1000) + 5, from: { id: 1001 }, chat: { id: 1001, type: 'private' }, text, ...extra } });

test('telegram: a message belongs to the Paperless that is connected when it arrives', async () => {
  const { connectionId, assertStillConnected } = runtime.load('services/paperlessConnection.js');
  const service = bots().telegram();
  service.users = new Map([['1001', { telegramId: '1001', paperlessToken: runtime.config.paperless.apiToken, paperlessUrl: runtime.config.paperless.apiUrl }]]);
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const seen = [];
  service.handleQuestion = async ({ text }) => {
    if (text === 'first') await held;
    seen.push([text, connectionId()]);
    assertStillConnected();
  };
  const before = connectionId();
  service.dispatch(message('first'));
  service.dispatch(message('second'));
  const lanes = [...service.lanes.values()];
  await connect(archives.find(({ apiUrl }) => apiUrl !== runtime.config.paperless.apiUrl), 'same');
  release();
  await Promise.all(lanes);
  assert.deepEqual(seen, [['first', before], ['second', before]]);
  assert.equal(service.sent.length, 2);
  for (const text of service.sent) assert.match(text, /another Paperless/);
});

test('a file sent before the change is not uploaded to the new Paperless', async () => {
  const next = archives.find(({ apiUrl }) => apiUrl !== runtime.config.paperless.apiUrl);
  const sentAt = Date.now() - 60_000;
  await connect(next);
  const telegram = bots().telegram();
  telegram.users = new Map([['1001', { telegramId: '1001', paperlessToken: next.token, paperlessUrl: next.apiUrl }]]);
  const handled = [];
  telegram.handleUpload = async () => { handled.push('upload'); };
  telegram.handleQuestion = async () => { handled.push('question'); };
  const old = { date: Math.floor(sentAt / 1000) };
  await telegram.handleUpdate(message(undefined, { ...old, document: { file_id: 'file' } }));
  await telegram.handleUpdate(message('What about document 1?', old));
  assert.deepEqual(handled, []);
  assert.match(telegram.sent[0], /before Tagvico was connected to another Paperless/);
  await telegram.handleUpdate(message(undefined, { document: { file_id: 'file' } }));
  assert.deepEqual(handled, ['upload']);

  const discord = bots().discord();
  discord.users = new Map([[DISCORD_ID, { discordId: DISCORD_ID, paperlessToken: next.token, paperlessUrl: next.apiUrl }]]);
  const replies = [];
  discord.sendText = async (_channel, text) => { replies.push(text); };
  discord.handleDmMessage = async () => { handled.push('discord'); };
  const direct = (createdTimestamp) => ({ author: { id: DISCORD_ID, bot: false }, channel: { type: 1 }, channelId: '2', createdTimestamp });
  await discord.handleMessage(direct(sentAt));
  assert.match(replies[0], /before Tagvico was connected/);
  await discord.handleMessage(direct(Date.now() + 5_000));
  assert.deepEqual(handled, ['upload', 'discord']);
});
