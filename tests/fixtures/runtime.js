'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startFakePaperless } = require('./fake-paperless');
const { startFakeAi } = require('./fake-ai');
const { watchModelRequests } = require('./watch-model-requests');

const dist = path.join(__dirname, '../../dist');

/**
 * The real backend services against an in-memory Paperless and AI endpoint,
 * with their own empty database. Call it once per test file, before anything
 * from dist/ is loaded: node:test runs every file in its own process.
 *
 * @param {object} [options]
 * @param {Record<string, string>} [options.env] Extra Tagvico settings.
 * @param {(request: object) => unknown} [options.reply] AI answer for a request.
 */
async function startRuntime({ env = {}, reply } = {}) {
  const dataDirectory = fs.mkdtempSync(path.join(process.env.TAGVICO_TEST_DATA_ROOT || os.tmpdir(), 'runtime-'));
  const paperless = await startFakePaperless({ strictFilters: true });
  const ai = await startFakeAi({ reply });
  /** Requests with text that went to the AI without the gate. */
  const unchecked = [];
  const stopWatching = watchModelRequests(ai.url, (message) => unchecked.push(message));
  Object.assign(process.env, {
    TAGVICO_DATA_DIR: dataDirectory,
    PAPERLESS_API_URL: paperless.apiUrl,
    PAPERLESS_API_TOKEN: paperless.token,
    AI_PROVIDER: 'compatible',
    COMPATIBLE_BASE_URL: ai.url,
    COMPATIBLE_MODEL: 'fake-model',
    COMPATIBLE_API_KEY: 'fake-key',
    TAGVICO_AI_INITIAL_SETUP: 'yes',
    API_KEY: 'runtime-api-key',
    JWT_SECRET: 'runtime-jwt-secret-of-sufficient-length',
    ...env
  });
  const load = (name) => {
    const loaded = require(path.join(dist, name));
    return loaded.default || loaded;
  };
  require(path.join(dist, 'services/paperlessHttp.js')).paperlessRetry.baseDelayMs = 0;
  const pipeline = require(path.join(dist, 'services/documentPipeline.js'));
  pipeline.retryDelay.baseMs = 0;
  return {
    dataDirectory,
    paperless,
    ai,
    unchecked,
    pipeline,
    config: load('config/config.js'),
    documents: load('models/document.js'),
    load,
    async close() {
      await load('models/document.js').closeDatabase();
      await Promise.all([paperless.close(), ai.close()]);
      stopWatching();
      fs.rmSync(dataDirectory, { recursive: true, force: true });
      if (unchecked.length) throw new Error(unchecked[0]);
    }
  };
}

module.exports = { startRuntime };
