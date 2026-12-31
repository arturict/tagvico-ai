'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { claim, lockFolder, watcher } = require('../scripts/single-writer');

const quiet = { warn() {} };
const hasFlock = spawnSync('flock', ['--version']).status === 0;

function folder(t) {
  const made = fs.mkdtempSync(path.join(os.tmpdir(), 'tagvico-writer-'));
  t.after(() => fs.rmSync(made, { recursive: true, force: true }));
  return made;
}

/** A Paperless that only knows tags. */
async function fakePaperless(t, names) {
  const tags = new Map(names.map((name, i) => [i + 1, name]));
  const server = http.createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const id = Number(request.url.match(/^\/api\/tags\/(\d+)\/$/)?.[1]);
    if (request.headers.authorization !== 'Token t') { response.writeHead(401).end('{}'); return; }
    if (request.method === 'DELETE') { tags.delete(id); response.writeHead(204).end(); return; }
    if (request.method === 'PATCH') tags.set(id, JSON.parse(raw).name);
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ results: [...tags].map(([key, name]) => ({ id: key, name })) }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { tags, names: () => [...tags.values()], env: { PAPERLESS_API_URL: `http://127.0.0.1:${server.address().port}`, PAPERLESS_API_TOKEN: 't' } };
}

const later = () => Math.floor(Date.now() / 1000) + 600;

test('refuses a data folder that the Blood version holds', { skip: !hasFlock }, async (t) => {
  const dir = folder(t);
  const blood = spawn('flock', ['-x', path.join(dir, '.tagvico.lock'), 'sh', '-c', 'echo ready; read _'], { stdio: ['pipe', 'pipe', 'ignore'] });
  await new Promise((resolve) => blood.stdout.once('data', resolve));
  await assert.rejects(claim({ TAGVICO_DATA_DIR: dir }, quiet), /using this data folder/);
  blood.stdin.end('\n');
  await new Promise((resolve) => blood.once('exit', resolve));
  const { fd } = await claim({ TAGVICO_DATA_DIR: dir }, quiet);
  t.after(() => fs.closeSync(fd));
  assert.equal(spawnSync('flock', ['-x', '-n', path.join(dir, '.tagvico.lock'), 'true']).status, 1, 'Blood is kept out while this version runs');
  const second = lockFolder(dir, quiet);
  assert.notEqual(second, null, 'a second current version starts as before');
  fs.closeSync(second);
});

test('refuses a Paperless that a Blood version already uses', async (t) => {
  const paperless = await fakePaperless(t, [`tagvico-blood-lease aaaaaaaaaaaa ${later()}`]);
  await assert.rejects(claim({ TAGVICO_DATA_DIR: folder(t), ...paperless.env }, quiet), /using this Paperless/);
  assert.equal(paperless.tags.size, 1);
});

test('starts when Paperless is not reachable yet', async (t) => {
  await claim({ TAGVICO_DATA_DIR: folder(t), PAPERLESS_API_URL: 'http://127.0.0.1:1', PAPERLESS_API_TOKEN: 't' }, quiet);
});

test('clears leases that ran out or came from this folder', async (t) => {
  const dir = folder(t);
  fs.writeFileSync(path.join(dir, '.tagvico-instance'), 'bbbbbbbbbbbb');
  const paperless = await fakePaperless(t, ['tagvico-blood-lease aaaaaaaaaaaa 1000', `tagvico-blood-lease bbbbbbbbbbbb ${later()}`, 'tagvico-blood-lease', 'Energy']);
  await watcher(dir, { env: paperless.env, log: quiet })();
  assert.deepEqual(paperless.names(), ['tagvico-blood-lease', 'Energy']);
  paperless.tags.set(9, `tagvico-blood-lease bbbbbbbbbbbb ${later()}`);
  await assert.rejects(watcher(dir, { env: paperless.env, log: quiet, locked: false })(), /using this Paperless/);
});

test('objects to a Blood version that comes later and tidies up', async (t) => {
  const paperless = await fakePaperless(t, []);
  const look = watcher(folder(t), { env: paperless.env, log: quiet });
  await look();
  paperless.tags.set(7, `tagvico-blood-lease aaaaaaaaaaaa ${later()}`);
  await look();
  assert.deepEqual(paperless.names(), ['tagvico-blood-lease aaaaaaaaaaaa veto']);
  for (let i = 0; i < 5; i += 1) await look();
  assert.deepEqual(paperless.names(), []);
});
