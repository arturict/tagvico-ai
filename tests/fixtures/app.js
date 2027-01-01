'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { startFakePaperless } = require('./fake-paperless');
const { startFakeAi } = require('./fake-ai');
const { REPORT } = require('./watch-model-requests');

const root = path.join(__dirname, '../..');

/** Below the range outgoing connections take their ports from, so none takes this one before the app starts. */
const freePort = () => new Promise((resolve) => {
  const server = net.createServer();
  const pick = () => server.listen(20_000 + Math.floor(Math.random() * 12_000), '127.0.0.1');
  server.on('error', pick);
  server.on('listening', () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
  pick();
});

/**
 * The built app as a container runs it: the backend and the Next.js server in
 * their own processes, set up and signed in. Tests talk to the public web
 * address, so what they see is what a browser sees.
 *
 * @param {object} [options]
 * @param {Record<string, string>} [options.settings] Saved settings (the .env in the data directory).
 * @param {(request: object) => unknown} [options.reply] AI answer for a request.
 * @param {(dataDirectory: string) => void} [options.prepare] Puts files into the data directory before the first start.
 */
async function startApp({ settings = {}, reply, prepare } = {}) {
  const dataDirectory = fs.mkdtempSync(path.join(process.env.TAGVICO_TEST_DATA_ROOT || os.tmpdir(), 'app-'));
  const paperless = await startFakePaperless();
  const ai = await startFakeAi({ reply });
  const saved = {
    PAPERLESS_API_URL: paperless.apiUrl,
    PAPERLESS_API_TOKEN: paperless.token,
    AI_PROVIDER: 'compatible',
    COMPATIBLE_BASE_URL: ai.url,
    COMPATIBLE_MODEL: 'fake-model',
    COMPATIBLE_API_KEY: 'fake-provider-credential',
    OLLAMA_API_URL: ai.url.replace(/\/v1$/, ''),
    OLLAMA_MODEL: 'fake-model',
    OLLAMA_API_KEY: 'fake-provider-credential',
    DISABLE_AUTOMATIC_PROCESSING: 'yes',
    TAGVICO_AI_INITIAL_SETUP: 'yes',
    API_KEY: 'app-api-key-for-tests',
    JWT_SECRET: 'app-jwt-secret-of-sufficient-length',
    ...settings
  };
  const envPath = path.join(dataDirectory, '.env');
  /** What is saved right now. The app changes it too. */
  const savedSettings = () => fs.existsSync(envPath) ? require('dotenv').parse(fs.readFileSync(envPath)) : {};
  const saveSettings = (changes = {}) => {
    Object.assign(saved, savedSettings(), changes);
    fs.writeFileSync(envPath, Object.entries(saved).map(([key, value]) => `${key}='${value}'\n`).join(''));
  };
  saveSettings();
  prepare?.(dataDirectory);

  const [port, backendPort] = [await freePort(), await freePort()];
  const output = [];
  let children = [];
  const launch = (args, environment) => {
    const child = spawn(process.execPath, args, {
      cwd: root,
      env: { PATH: process.env.PATH, HOME: dataDirectory, NODE_ENV: 'production', TAGVICO_DATA_DIR: dataDirectory, TELEMETRY_ENABLED: 'no', COOKIE_SECURE_MODE: 'never', NODE_OPTIONS: `--require ${require.resolve('./watch-model-requests')}`, TAGVICO_TEST_AI_URL: ai.url, JWT_SECRET: saved.JWT_SECRET, ...environment },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => output.push(String(chunk)));
    children.push(child);
    return child;
  };
  const url = `http://127.0.0.1:${port}`;
  const backendUrl = `http://127.0.0.1:${backendPort}`;
  const ready = async (address) => {
    for (let attempt = 0; attempt < 600; attempt += 1) {
      if ((await fetch(address).catch(() => null))?.ok) return;
      if (children.some((child) => child.exitCode !== null)) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`${address} did not start:\n${output.join('').slice(-3000)}`);
  };
  const start = async (environment = {}) => {
    launch(['dist/server.js'], { ...environment, TAGVICO_AI_PORT: String(backendPort) });
    await ready(`${backendUrl}/health`);
    launch([require.resolve('next/dist/bin/next'), 'start', '-p', String(port)], { ...environment, TAGVICO_BACKEND_URL: backendUrl });
    await ready(`${url}/login`);
  };
  const stop = async () => {
    await Promise.all(children.map((child) => new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once('exit', resolve);
      child.kill('SIGTERM');
    })));
    children = [];
  };
  await start();

  const Database = require('better-sqlite3');
  const database = (action) => {
    const db = new Database(path.join(dataDirectory, 'documents.db'));
    try { return action(db); } finally { db.close(); }
  };
  database((db) => db.prepare("INSERT OR IGNORE INTO users (id, username, password) VALUES (1, 'owner', 'no-password')").run());
  const cookie = `jwt=${require('jsonwebtoken').sign({ id: 1, username: 'owner' }, saved.JWT_SECRET)}`;

  /** The connection id that is valid now, as a page loaded this moment has it. */
  const connection = () => database((db) => {
    try {
      const id = db.prepare('SELECT connection FROM paperless_identity').pluck().get();
      return typeof id === 'string' ? id : '';
    } catch { return ''; }
  });
  /** What a request says about its connection: that of a page loaded just now, unless a test gives another one. '' leaves it out. */
  const connectionHeader = (id) => id ? { 'x-tagvico-connection': id } : {};

  /** A request of the signed-in browser. */
  const call = async (route, body, method = body === undefined ? 'GET' : 'POST', from = connection()) => {
    const response = await fetch(`${url}${route}`, {
      method,
      headers: { cookie, origin: url, ...connectionHeader(from), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* a page */ }
    return { status: response.status, text, json, connection: response.headers.get('x-tagvico-connection') };
  };

  return {
    url,
    backendUrl,
    paperless,
    ai,
    database,
    dataDirectory,
    apiKey: saved.API_KEY,
    call,
    cookie,
    connection,
    saveSettings,
    savedSettings,
    /** A request of a program with the API key, straight to the backend. */
    async api(route, body, method = body === undefined ? 'GET' : 'POST', from = connection(), key = savedSettings().API_KEY) {
      const response = await fetch(`${backendUrl}${route}`, {
        method,
        headers: { 'x-api-key': key, 'content-type': 'application/json', ...connectionHeader(from) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      });
      return { status: response.status, json: await response.json().catch(() => null), connection: response.headers.get('x-tagvico-connection') };
    },
    /** Waits until `check` returns something, and returns it. */
    async until(check, description = 'the expected state') {
      for (let attempt = 0; attempt < 400; attempt += 1) {
        const value = await check();
        if (value) return value;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error(`Waited in vain for ${description}:\n${output.join('').slice(-3000)}`);
    },
    /** Stops both processes and starts them again. `between` runs while they are down. */
    async restart({ environment, between } = {}) {
      await stop();
      await between?.();
      await start(environment);
    },
    /** Everything both processes have logged so far. */
    log: () => output.join(''),
    async close() {
      await stop();
      await Promise.all([paperless.close(), ai.close()]);
      fs.rmSync(dataDirectory, { recursive: true, force: true });
      const unchecked = output.join('').indexOf(REPORT);
      if (unchecked >= 0) throw new Error(output.join('').slice(unchecked, unchecked + 2000));
    }
  };
}

module.exports = { startApp };
