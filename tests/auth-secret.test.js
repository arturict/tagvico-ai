const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const modulePath = path.join(root, 'dist/services/authSecret.js');

function readSecretInChild(cwd, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const environment = { ...process.env, ...extraEnv, TAGVICO_DATA_DIR: path.join(cwd, 'private-data') };
    delete environment.JWT_SECRET;
    const child = spawn(process.execPath, ['-e', `process.stdout.write(require(${JSON.stringify(modulePath)}).getJwtSecret())`], { cwd, env: environment, windowsHide: true });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    // 'exit' can fire before the output has been read completely.
    child.once('close', (code) => code === 0 ? resolve(stdout) : reject(new Error(stderr || `child exited ${code}`)));
  });
}

test('concurrent first starts converge on one durable JWT secret', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tagvico-auth-secret-'));
  try {
    const secrets = await Promise.all(Array.from({ length: 8 }, () => readSecretInChild(cwd)));
    assert.equal(new Set(secrets).size, 1);
    assert.equal(secrets[0].length, 128);
    assert.equal(fs.readFileSync(path.join(cwd, 'private-data', '.jwt-secret'), 'utf8').trim(), secrets[0]);
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});

test('a start waits for a secret another process is still writing', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tagvico-auth-secret-'));
  const secretPath = path.join(cwd, 'private-data', '.jwt-secret');
  const secret = 'a'.repeat(128);
  // The child sees an empty file, then the content appears while it waits.
  const script = `
    const fs = require('node:fs');
    const read = fs.readFileSync;
    let reads = 0;
    fs.readFileSync = (file, ...rest) => String(file).endsWith('.jwt-secret') && ++reads === 2
      ? (fs.writeFileSync(file, ${JSON.stringify(secret)}), read(file, ...rest))
      : read(file, ...rest);
    process.stdout.write(require(${JSON.stringify(modulePath)}).getJwtSecret());
  `;
  try {
    fs.mkdirSync(path.dirname(secretPath));
    fs.writeFileSync(secretPath, '');
    const environment = { ...process.env, TAGVICO_DATA_DIR: path.dirname(secretPath) };
    delete environment.JWT_SECRET;
    const result = spawnSync(process.execPath, ['-e', script], { cwd, encoding: 'utf8', env: environment });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, secret);
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});

test('short explicit JWT secrets fail closed', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tagvico-auth-short-'));
  try {
    const result = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(modulePath)}).getJwtSecret()`], { cwd, encoding: 'utf8', env: { ...process.env, JWT_SECRET: 'too-short', TAGVICO_DATA_DIR: path.join(cwd, 'data') } });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /at least 32 characters/);
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});
