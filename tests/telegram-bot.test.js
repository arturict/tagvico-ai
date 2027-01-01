const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const axios = require('axios');

const telegramBot = require('../dist/services/telegramBotService');
const { TelegramPaperlessClient, telegramPaperlessInternals } = require('../dist/services/telegramPaperlessClient');
const config = require('../dist/config/config');

const allowedUser = {
  telegramId: '123',
  paperlessToken: 'alice-token',
  paperlessUrl: 'http://paperless:8000/api'
};

function serviceWithAllowedUser() {
  const service = new telegramBot.TelegramBotService();
  service.users = new Map([[allowedUser.telegramId, allowedUser]]);
  return service;
}

test('Telegram allowlist accepts arrays and isolates each Paperless token', () => {
  const users = telegramBot.parseTelegramUsers(JSON.stringify([
    { telegramId: '123', paperlessToken: 'alice-token' },
    { telegram_id: 456, paperless_token: 'bob-token', paperless_url: 'https://paperless.example' },
    { telegramId: 'not-an-id', paperlessToken: 'ignored' }
  ]), 'http://paperless:8000/api');

  assert.equal(users.size, 2);
  assert.deepEqual(users.get('123'), {
    telegramId: '123',
    paperlessToken: 'alice-token',
    paperlessUrl: 'http://paperless:8000/api'
  });
  assert.equal(users.get('456').paperlessToken, 'bob-token');
  assert.equal(users.get('456').paperlessUrl, 'https://paperless.example');
});

test('Telegram allowlist also accepts an id-to-token object', () => {
  const users = telegramBot.parseTelegramUsers('{"789":"token-789"}', 'https://paperless.example/api');
  assert.equal(users.get('789').paperlessToken, 'token-789');
});

test('answer citations only expose documents returned by the current search', () => {
  const documents = [{ id: 10 }, { id: 11 }];
  const ids = telegramBot.internals.extractDocumentIds('Use [doc:10], ignore [doc:99], and repeat [doc:10].', documents);
  assert.deepEqual(ids, [10]);
  assert.equal(
    telegramBot.internals.cleanAnswerCitations('Found it [doc:10].'),
    'Found it (document 10).'
  );
});

test('Telegram messages are split below the API text limit', () => {
  const chunks = telegramBot.internals.chunkTelegramText('word '.repeat(2500));
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((chunk) => chunk.length <= 4000));
});

test('Paperless task parsing recognizes duplicate document links', () => {
  assert.equal(
    telegramPaperlessInternals.relatedDocumentId({
      status: 'FAILURE',
      result: 'Duplicate detected: document 42 already exists.'
    }),
    42
  );
  assert.equal(
    telegramPaperlessInternals.relatedDocumentId({ related_document: { id: 77 } }),
    77
  );
  assert.equal(
    telegramPaperlessInternals.relatedDocumentId({ status: 'SUCCESS', result: 'New document id 88 created successfully.' }),
    88
  );
});

test('Paperless URLs are normalized to one API suffix', () => {
  assert.equal(telegramPaperlessInternals.normalizeApiUrl('https://paperless.example/'), 'https://paperless.example/api');
  assert.equal(telegramPaperlessInternals.normalizeApiUrl('https://paperless.example/api/'), 'https://paperless.example/api');
});

test('Paperless downloads enforce Telegram size limits before metadata lookup', async () => {
  const originalAxiosCreate = axios.create;
  const oversized = Object.assign(new Error('download exceeds the configured response limit'), {
    code: 'ERR_FR_MAX_BODY_LENGTH_EXCEEDED'
  });
  let metadataRequested = false;

  try {
    axios.create = () => ({
      interceptors: { request: { use() {} }, response: { use() {} } },
      get: async (url, requestConfig) => {
        if (url.endsWith('/download/')) {
          assert.equal(requestConfig.responseType, 'arraybuffer');
          assert.equal(requestConfig.maxContentLength, 50 * 1024 * 1024);
          throw oversized;
        }
        metadataRequested = true;
        throw new Error(`Unexpected metadata request: ${url}`);
      }
    });

    const client = new TelegramPaperlessClient('https://paperless.example/api', 'test-token');
    await assert.rejects(() => client.downloadDocument(42), (error) => error === oversized);
  } finally {
    axios.create = originalAxiosCreate;
  }

  assert.equal(metadataRequested, false);
});

test('within-limit Paperless downloads preserve filename and content type', async () => {
  const originalAxiosCreate = axios.create;
  const file = Buffer.from('PDF-BYTES');

  try {
    axios.create = () => ({
      interceptors: { request: { use() {} }, response: { use() {} } },
      get: async (url, requestConfig) => {
        if (url.endsWith('/download/')) {
          assert.equal(requestConfig.maxContentLength, 50 * 1024 * 1024);
          return {
            data: file,
            headers: {
              'content-disposition': 'attachment; filename="invoice.pdf"',
              'content-type': 'application/pdf'
            }
          };
        }
        assert.equal(url, '/documents/7/');
        return { data: { id: 7, title: 'Invoice', original_file_name: 'fallback.pdf' } };
      }
    });

    const client = new TelegramPaperlessClient('https://paperless.example/api', 'test-token');
    const result = await client.downloadDocument(7);
    assert.equal(result.buffer.toString(), 'PDF-BYTES');
    assert.equal(result.filename, 'invoice.pdf');
    assert.equal(result.mimeType, 'application/pdf');
  } finally {
    axios.create = originalAxiosCreate;
  }
});

test('Telegram routing ignores groups and unknown IDs, then selects the allowlisted user', async () => {
  const service = serviceWithAllowedUser();
  const routed = [];
  service.handleQuestion = async (message, user) => routed.push({ message, user });

  await service.handleUpdate({
    update_id: 1,
    message: { message_id: 1, from: { id: 123 }, chat: { id: -1, type: 'group' }, text: 'private data?' }
  });
  await service.handleUpdate({
    update_id: 2,
    message: { message_id: 2, from: { id: 999 }, chat: { id: 999, type: 'private' }, text: 'private data?' }
  });
  assert.equal(routed.length, 0);

  const message = { message_id: 3, from: { id: 123 }, chat: { id: 123, type: 'private' }, text: 'my invoices' };
  await service.handleUpdate({ update_id: 3, message });
  assert.deepEqual(routed, [{ message, user: allowedUser }]);
  assert.equal(routed[0].user.paperlessToken, 'alice-token');
});

test('download callbacks use the requesting user Paperless client and return the original', async () => {
  const service = serviceWithAllowedUser();
  const calls = [];
  let selectedUser;
  service.call = async (method, body) => calls.push({ method, body });
  service.paperlessFor = (user) => {
    selectedUser = user;
    return {
      downloadDocument: async (id) => ({
        buffer: Buffer.from(`document-${id}`),
        filename: 'invoice.pdf',
        mimeType: 'application/pdf'
      })
    };
  };
  let sent;
  service.sendDocument = async (...args) => { sent = args; };

  const { documentButton } = require('../dist/services/companionBotInternals');
  const tap = (data) => service.handleCallback({ id: 'callback-1', from: { id: 123 }, data, message: { message_id: 4, chat: { id: 123, type: 'private' } } });
  // Telegram keeps old messages for good: 42 may be another document by now.
  for (const old of ['doc:42', `doc:42:${'0'.repeat(32)}`]) {
    await tap(old);
    assert.match(calls.at(-1).body.text, /too old/, old);
  }
  assert.equal(selectedUser, undefined);
  calls.length = 0;
  assert.ok(`doc:${documentButton(999_999_999)}`.length <= 64, 'the most Telegram accepts');
  await tap(`doc:${documentButton(42)}`);

  assert.equal(selectedUser.paperlessToken, 'alice-token');
  assert.deepEqual(calls.map(({ method }) => method), ['answerCallbackQuery', 'sendChatAction']);
  assert.equal(sent[0], 123);
  assert.equal(sent[1].toString(), 'document-42');
  assert.equal(sent[2], 'invoice.pdf');
});

test('Telegram upload waits for Paperless and links the existing document on duplicates', async () => {
  const service = serviceWithAllowedUser();
  const originalAxiosGet = axios.get;
  const messages = [];
  let uploaded;
  try {
    axios.get = async () => ({ data: Buffer.from('pdf'), headers: { 'content-type': 'application/pdf' } });
    service.call = async (method) => method === 'getFile'
      ? { file_path: 'documents/invoice.pdf', file_size: 3 }
      : undefined;
    service.sendText = async (...args) => messages.push(args);
    service.paperlessFor = (user) => ({
      uploadDocument: async (buffer, filename, mimeType) => {
        uploaded = { user, buffer, filename, mimeType };
        return 'task-1';
      },
      waitForConsumption: async (taskId) => {
        assert.equal(taskId, 'task-1');
        return { documentId: 77, duplicate: true, task: { status: 'FAILURE' } };
      }
    });

    await service.handleUpload({
      message_id: 5,
      from: { id: 123 },
      chat: { id: 123, type: 'private' },
      document: { file_id: 'telegram-file', file_name: 'invoice.pdf', mime_type: 'application/pdf', file_size: 3 }
    }, allowedUser);
  } finally {
    axios.get = originalAxiosGet;
  }

  assert.equal(uploaded.user.paperlessToken, 'alice-token');
  assert.equal(uploaded.buffer.toString(), 'pdf');
  assert.equal(uploaded.filename, 'invoice.pdf');
  assert.equal(messages.at(-1)[1], 'Paperless detected a duplicate. I kept the existing document.');
  assert.deepEqual(messages.at(-1)[2], [{ id: 77, title: 'Existing document' }]);
});

test('successful uploads do not classify unless automatic metadata is explicitly enabled', async () => {
  const service = serviceWithAllowedUser();
  const originalAxiosGet = axios.get;
  const originalAutomaticMetadata = config.telegram.automaticUploadMetadata;
  const messages = [];
  let classified = false;
  try {
    config.telegram.automaticUploadMetadata = 'no';
    axios.get = async () => ({ data: Buffer.from('photo'), headers: { 'content-type': 'image/jpeg' } });
    service.call = async (method) => method === 'getFile' ? { file_path: 'photos/photo.jpg' } : undefined;
    service.sendText = async (...args) => messages.push(args);
    service.classifyUpload = async () => {
      classified = true;
      return 'classified';
    };
    service.paperlessFor = () => ({
      uploadDocument: async () => 'task-2',
      waitForConsumption: async () => ({ documentId: 88, duplicate: false, task: { status: 'SUCCESS' } })
    });

    await service.handleUpload({
      message_id: 6,
      from: { id: 123 },
      chat: { id: 123, type: 'private' },
      photo: [{ file_id: 'photo-small' }, { file_id: 'photo-large' }]
    }, allowedUser);
  } finally {
    axios.get = originalAxiosGet;
    config.telegram.automaticUploadMetadata = originalAutomaticMetadata;
  }

  assert.equal(classified, false);
  assert.match(messages.at(-1)[1], /Automatic Telegram metadata is off/);
  assert.deepEqual(messages.at(-1)[2], [{ id: 88, title: 'telegram-photo-6.jpg' }]);
});

test('successful uploads classify only after the automatic metadata opt-in is enabled', async () => {
  const service = serviceWithAllowedUser();
  const originalAxiosGet = axios.get;
  const originalAutomaticMetadata = config.telegram.automaticUploadMetadata;
  const messages = [];
  try {
    config.telegram.automaticUploadMetadata = 'yes';
    axios.get = async () => ({ data: Buffer.from('pdf'), headers: { 'content-type': 'application/pdf' } });
    service.call = async (method) => method === 'getFile' ? { file_path: 'documents/new.pdf' } : undefined;
    service.sendText = async (...args) => messages.push(args);
    service.classifyUpload = async (paperless, documentId) => {
      assert.equal(paperless.kind, 'per-user-client');
      assert.equal(documentId, 89);
      return 'classified after opt-in';
    };
    service.paperlessFor = () => ({
      kind: 'per-user-client',
      uploadDocument: async () => 'task-3',
      waitForConsumption: async () => ({ documentId: 89, duplicate: false, task: { status: 'SUCCESS' } })
    });

    await service.handleUpload({
      message_id: 7,
      from: { id: 123 },
      chat: { id: 123, type: 'private' },
      document: { file_id: 'new-file', file_name: 'new.pdf', mime_type: 'application/pdf' }
    }, allowedUser);
  } finally {
    axios.get = originalAxiosGet;
    config.telegram.automaticUploadMetadata = originalAutomaticMetadata;
  }

  assert.equal(messages.at(-1)[1], 'classified after opt-in');
  assert.deepEqual(messages.at(-1)[2], [{ id: 89, title: 'new.pdf' }]);
});

test('Compose passes every Telegram setting through with automatic metadata off by default', () => {
  const compose = fs.readFileSync(path.join(__dirname, '..', 'docker-compose.yml'), 'utf8');
  // Settings-managed values pass through empty so Compose does not lock them in the UI;
  // config/config.ts supplies the defaults (bot off, automatic metadata off, reminders on).
  const expected = {
    TELEGRAM_BOT_ENABLED: '',
    TELEGRAM_BOT_TOKEN: '',
    TELEGRAM_USERS_JSON: '',
    TELEGRAM_POLL_TIMEOUT_SECONDS: '30',
    TELEGRAM_UPLOAD_TIMEOUT_SECONDS: '180',
    TELEGRAM_MAX_DOCUMENTS: '8',
    TELEGRAM_HISTORY_TURNS: '6',
    TELEGRAM_MAX_FILE_BYTES: '20971520',
    TELEGRAM_UPLOAD_AUTOMATIC_METADATA: '',
    TELEGRAM_ACTION_REMINDERS: ''
  };
  for (const [name, fallback] of Object.entries(expected)) {
    assert.match(compose, new RegExp(`${name}: \\${'${'}${name}:-${fallback.replace(/[\\[\]]/g, '\\$&')}\\}`));
  }
});

test('a new bot token starts polling from offset 0 while a restart with the same token keeps its offset', async () => {
  const service = new telegramBot.TelegramBotService();
  const original = { ...config.telegram };
  const offsets = [];
  let firstPollOfRun = true;
  let waiting = () => {};
  service.stopWatchingSettings = () => {};
  service.handleUpdate = async () => {};
  service.identifyBot = async () => {};
  service.call = async (method, body, signal) => {
    if (method !== 'getUpdates') return undefined;
    offsets.push(body.offset);
    if (firstPollOfRun) {
      firstPollOfRun = false;
      return [{ update_id: 900 }];
    }
    // Long poll: stay open until stop() aborts it.
    await new Promise((resolve) => {
      signal.addEventListener('abort', resolve, { once: true });
      waiting();
    });
    throw new Error('aborted');
  };
  const restartWith = async (botToken) => {
    config.telegram.botToken = botToken;
    firstPollOfRun = true;
    const secondPoll = new Promise((resolve) => { waiting = resolve; });
    service.start();
    await secondPoll;
    await service.stop();
  };
  try {
    config.telegram.enabled = 'yes';
    config.telegram.usersJson = JSON.stringify([{ telegramId: '123', paperlessToken: 'alice-token', paperlessUrl: 'http://paperless:8000/api' }]);
    config.telegram.actionReminders = 'no';
    await restartWith('111111111:' + 'A'.repeat(35));
    assert.deepEqual(offsets, [0, 901]);

    offsets.length = 0;
    await restartWith('111111111:' + 'A'.repeat(35));
    assert.equal(offsets[0], 901, 'the same bot continues after the last handled update');

    offsets.length = 0;
    await restartWith('222222222:' + 'B'.repeat(35));
    assert.equal(offsets[0], 0, 'a different bot must not inherit the old offset');
  } finally {
    await service.stop();
    Object.assign(config.telegram, original);
  }
});

test('an upload waiting for OCR does not hold up questions, and messages of one person stay in order', async () => {
  const service = serviceWithAllowedUser();
  service.users.set('456', { ...allowedUser, telegramId: '456' });
  const finished = [];
  const gate = () => { let open; const opened = new Promise((resolve) => { open = resolve; }); return { open, opened }; };
  const [ocr, slowAnswer, otherAnswered, secondAnswered] = [gate(), gate(), gate(), gate()];
  service.handleUpload = async () => { await ocr.opened; finished.push('upload'); };
  service.handleQuestion = async (message) => {
    if (message.text === 'slow') await slowAnswer.opened;
    finished.push(`${message.from.id}:${message.text}`);
    if (message.text === 'other person') otherAnswered.open();
    if (message.text === 'second') secondAnswered.open();
  };
  const message = (id, extra) => ({ update_id: 1, message: { message_id: 1, from: { id }, chat: { id, type: 'private' }, ...extra } });
  service.dispatch(message(123, { document: { file_id: 'file' } }));
  service.dispatch(message(123, { text: 'slow' }));
  service.dispatch(message(123, { text: 'second' }));
  service.dispatch(message(456, { text: 'other person' }));
  service.dispatch(message(789, { text: 'stranger' }));
  const lanes = [...service.lanes.values()];
  assert.equal(lanes.length, 3, 'a stranger gets no lane');
  // Each step waits for the one before. A message that is held up by another one never gets there.
  await otherAnswered.opened;
  slowAnswer.open();
  await secondAnswered.opened;
  ocr.open();
  await Promise.all(lanes);
  assert.deepEqual(finished, ['456:other person', '123:slow', '123:second', 'upload']);
  assert.equal(service.lanes.size, 0);
});

test('Telegram rate limits are waited out, other errors are not repeated', async (t) => {
  const service = serviceWithAllowedUser();
  const originalPost = axios.post;
  t.after(() => { axios.post = originalPost; });
  const failure = (status, data = {}) => Object.assign(new Error(`status ${status}`), { isAxiosError: true, response: { status, data } });
  let attempts = 0;
  axios.post = async () => {
    attempts += 1;
    if (attempts === 1) throw failure(429, { parameters: { retry_after: 0.01 } });
    return { data: { ok: true, result: 'sent' } };
  };
  assert.equal(await service.call('sendMessage', {}), 'sent');
  assert.equal(attempts, 2);

  attempts = 0;
  axios.post = async () => { attempts += 1; throw failure(400); };
  await assert.rejects(service.call('sendMessage', {}));
  assert.equal(attempts, 1);
});

test('an approval tapped while Tagvico was down still counts, and its buttons disappear', async (t) => {
  const service = serviceWithAllowedUser();
  service.users.set('123', { ...allowedUser, householdId: 'household', memberId: 'member' });
  const actionCenter = require('../dist/models/actionCenter');
  const originalDecide = actionCenter.decideApproval;
  t.after(() => { actionCenter.decideApproval = originalDecide; });
  const decisions = [];
  const calls = [];
  actionCenter.decideApproval = (...args) => decisions.push(args);
  service.call = async (method, body) => {
    calls.push({ method, body });
    if (method === 'answerCallbackQuery') throw new Error('query is too old');
  };
  await service.handleCallback({
    id: 'old', from: { id: 123 }, data: 'approval:reject:550e8400-e29b-41d4-a716-446655440000',
    message: { message_id: 44, chat: { id: 123, type: 'private' } }
  });
  assert.deepEqual(decisions, [['household', '550e8400-e29b-41d4-a716-446655440000', 'member', 'rejected']]);
  const edit = calls.find(({ method }) => method === 'editMessageReplyMarkup');
  assert.equal(edit.body.message_id, 44);
  assert.deepEqual(edit.body.reply_markup, { inline_keyboard: [] });
});
