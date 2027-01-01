'use strict';

// A file sent to the Telegram bot, from the message to the change in Paperless.

const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const { startRuntime } = require('./fixtures/runtime');

test('a Telegram upload keeps the correspondent, and tags somebody adds while the AI works', async (t) => {
  const confidence = { title: 0.99, tags: 0.99, correspondent: 0.99, document_type: 0.99, document_date: 0.99, custom_fields: 0.99 };
  let during = () => {};
  const runtime = await startRuntime({
    env: { TAGVICO_WRITE_MODE: 'automatic', TELEGRAM_UPLOAD_AUTOMATIC_METADATA: 'yes' },
    reply: () => { during(); return { title: 'Example invoice', tags: ['Invoice'], correspondent: 'Example AG', document_date: '2026-02-31', confidence }; }
  });
  t.after(() => runtime.close());
  const { paperless } = runtime;
  const [inbox, urgent] = ['Inbox', 'Urgent'].map((name) => paperless.add('tags', { name }).id);
  const bank = paperless.add('correspondents', { name: 'Bank' }).id;
  const { id } = paperless.addDocument({ title: 'scan_001', content: 'Invoice from Example AG for the month of July.', created: '2026-01-15', tags: [inbox], correspondent: bank });
  during = () => { paperless.document(id).tags = [inbox, urgent]; during = () => {}; };

  const { TelegramBotService } = runtime.load('services/telegramBotService.js');
  const { TelegramPaperlessClient } = runtime.load('services/telegramPaperlessClient.js');
  const service = new TelegramBotService();
  const messages = [];
  service.call = async (method, body) => {
    if (method === 'sendMessage') messages.push(body.text);
    return method === 'getFile' ? { file_path: 'documents/scan.pdf' } : {};
  };
  service.paperlessFor = () => Object.assign(new TelegramPaperlessClient(paperless.apiUrl, paperless.token), {
    uploadDocument: async () => 'task-1',
    waitForConsumption: async () => ({ documentId: id, duplicate: false })
  });
  t.mock.method(axios, 'get', async () => ({ data: Buffer.from('pdf'), headers: {} }));

  await service.handleUpload({
    message_id: 1, from: { id: 123 }, chat: { id: 123, type: 'private' },
    document: { file_id: 'file', file_name: 'scan.pdf', mime_type: 'application/pdf' }
  }, { telegramId: '123', paperlessToken: paperless.token, paperlessUrl: paperless.apiUrl });

  const saved = paperless.document(id);
  assert.equal(saved.title, 'Example invoice', messages.join('\n'));
  assert.equal(saved.correspondent, bank);
  assert.ok(saved.tags.includes(urgent), 'the tag added meanwhile is still there');
  assert.deepEqual(saved.tags.map((tag) => paperless.store.tags.get(tag).name).sort(), ['Inbox', 'Invoice', 'Urgent']);
  assert.equal(saved.created, '2026-01-15');
});
