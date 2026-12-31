// Runs the real scripts/switch-version.sh on real containers of both versions, in both
// directions and with everything that can go wrong on the way. It needs Docker and an image of
// the current version in SWITCH_NODE_IMAGE; the script builds the Blood image itself.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '../..');
const SCRIPT = path.join(ROOT, 'scripts/switch-version.sh');
const IMAGE = process.env.SWITCH_NODE_IMAGE || 'tagvico-switch-node';
const DOCKER = execFileSync('sh', ['-c', 'command -v docker']).toString().trim();
const docker = (...args) => execFileSync(DOCKER, args, { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 28 });

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'tagvico-switch-script-'));
const homes = [];

/** An installation in its own folder, with a volume name nobody could guess. */
function install(name, { volume = `${name}-somewhere-else` } = {}) {
  const dir = path.join(work, name);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'compose.yml'), `name: ${name}
services:
  tagvico-ai:
    image: ${IMAGE}
    environment:
      TAGVICO_AI_PORT: 3456
      TAGVICO_TELEMETRY_ENDPOINT: http://127.0.0.1:9/
    volumes: ["data:/app/data"]
volumes:
  data:
    name: ${volume}
`);
  fs.writeFileSync(path.join(dir, '.env'), '# mine\nTZ=Europe/Zurich\nOTHER="a = b"\n', { mode: 0o600 });
  const home = { name, dir, volume, env: () => fs.readFileSync(path.join(dir, '.env'), 'utf8'), compose: (...args) => execFileSync(DOCKER, ['compose', ...args], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim() };
  homes.push(home);
  return home;
}
const id = (home) => docker('ps', '-aq', '--filter', `label=com.docker.compose.project=${home.name}`, '--filter', 'label=com.docker.compose.service=tagvico-ai').toString().trim();
function health(home) {
  try { return JSON.parse(docker('exec', id(home), 'curl', '-fsS', '-m', '5', 'http://localhost:3456/health').toString()); } catch { return null; }
}
const speaks = (home) => { const answer = health(home); return answer?.status === 'healthy' ? answer.engine || 'node' : null; };
async function until(what, check) {
  for (let i = 0; i < 90; i += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`Waited too long for ${what}`);
}
const running = (home) => id(home) !== '' && docker('inspect', '-f', '{{.State.Running}}', id(home)).toString().trim() === 'true';

/** The ignored document that says these are the data from before; read from the volume itself. */
function remembered(tar) {
  const out = fs.mkdtempSync(path.join(work, 'look-'));
  execFileSync('tar', ['-x', '-C', out, '-f', '-'], { input: tar });
  const db = new DatabaseSync(path.join(out, 'data/documents.db'));
  try { return db.prepare('SELECT reason FROM ignored_documents WHERE document_id = 77').get()?.reason; } finally { db.close(); }
}
const inVolume = (home) => remembered(docker('cp', `${id(home)}:/app/data`, '-'));
const copies = (home) => fs.readdirSync(home.dir).filter((name) => name.startsWith('tagvico-backup-'));

/** Runs the script. `broken` is shell code that sees every call of docker first. */
function change(home, target, { broken, patience = 90, started } = {}) {
  let PATH = process.env.PATH;
  if (broken) {
    const bin = fs.mkdtempSync(path.join(work, 'bin-'));
    fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh\n${broken}\nexec ${DOCKER} "$@"\n`, { mode: 0o755 });
    PATH = `${bin}:${PATH}`;
  }
  const child = spawn(SCRIPT, [target], { cwd: home.dir, env: { ...process.env, PATH, TAGVICO_SWITCH_TIMEOUT: String(patience) } });
  const result = { child, text: '' };
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (part) => { result.text += part; started?.(result); });
  return new Promise((resolve) => child.once('close', (code) => resolve({ ...result, code })));
}

/** The state that every failed change has to leave behind. */
async function asBefore(home, before_, result, message) {
  assert.notEqual(result.code, 0, result.text);
  assert.match(result.text, message);
  assert.doesNotMatch(result.text, /now runs/);
  assert.equal(home.env(), before_.env, '.env is as before, to the byte');
  if (before_.speaks) assert.equal(speaks(home), before_.speaks, result.text);
  assert.equal(running(home), Boolean(before_.speaks));
}

let home;
before(async () => {
  home = install(`tagvico-switch-${process.pid}`);
  home.compose('up', '-d');
  await until('the current version', () => speaks(home) === 'node');
  docker('exec', id(home), 'node', '-e', "new (require('node:sqlite').DatabaseSync)('/app/data/documents.db').exec(\"INSERT INTO ignored_documents (document_id, title, reason) VALUES (77, 'x', 'still here')\")");
});
after(() => {
  for (const { dir, name, volume } of homes) {
    const left = docker('ps', '-aq', '--filter', `label=com.docker.compose.project=${name}`).toString().split('\n').filter(Boolean);
    if (left.length) docker('rm', '-f', ...left);
    try { docker('volume', 'rm', volume); } catch { /* never made */ }
    try { docker('network', 'rm', `${name}_default`); } catch { /* never made */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
  fs.rmSync(work, { recursive: true, force: true });
});

test('to Blood and back, with a compared copy', async () => {
  const env = home.env();
  const there = await change(home, 'blood', { patience: 600 });
  assert.equal(there.code, 0, there.text);
  assert.match(there.text, /now runs the Blood version/);
  assert.match(there.text, /only reads for now/);
  assert.equal(speaks(home), 'blood', 'it answers when the script says so');
  assert.equal(inVolume(home), 'still here');
  assert.ok(home.env().startsWith(env), 'the other settings stay');
  assert.equal(fs.statSync(path.join(home.dir, '.env')).mode & 0o777, 0o600);
  const [copy, ...more] = copies(home);
  assert.deepEqual(more, []);
  const tar = path.join(home.dir, copy, 'data.tar');
  assert.equal(fs.statSync(tar).mode & 0o777, 0o600);
  assert.equal(remembered(fs.readFileSync(tar)), 'still here');
  home.compose('down');
  home.compose('up', '-d');
  await until('Blood after a plain "up"', () => speaks(home) === 'blood');

  const back = await change(home, 'node');
  assert.equal(back.code, 0, back.text);
  assert.equal(speaks(home), 'node');
  assert.equal(inVolume(home), 'still here');
  assert.equal(home.env(), env);
  assert.match((await change(home, 'node')).text, /Already set to node/);
});

test('finds the data when the container was removed', async () => {
  const env = home.env();
  home.compose('down');
  const known = copies(home);
  const there = await change(home, 'blood');
  assert.equal(there.code, 0, there.text);
  assert.equal(speaks(home), 'blood');
  assert.equal(inVolume(home), 'still here');
  const [copy] = copies(home).filter((name) => !known.includes(name));
  assert.equal(remembered(fs.readFileSync(path.join(home.dir, copy, 'data.tar'))), 'still here');
  assert.equal((await change(home, 'node')).code, 0);
  assert.equal(home.env(), env);
});

test('a copy can be put back with the command in blood/README.md', async () => {
  const [copy] = copies(home);
  docker('exec', id(home), 'node', '-e', "new (require('node:sqlite').DatabaseSync)('/app/data/documents.db').exec('DELETE FROM ignored_documents')");
  assert.equal(inVolume(home), undefined);
  const block = fs.readFileSync(path.join(ROOT, 'blood/README.md'), 'utf8').match(/```bash\n(docker compose stop[\s\S]*?)```/)[1].replace('tagvico-backup-…', copy);
  execFileSync('sh', ['-ec', block], { cwd: home.dir, stdio: 'pipe' });
  await until('the current version', () => speaks(home) === 'node');
  assert.equal(inVolume(home), 'still here');
});

test('changes nothing when Docker cannot say what runs', async () => {
  const state = { env: home.env(), speaks: 'node' };
  const container = id(home);
  const known = copies(home);
  await asBefore(home, state, await change(home, 'blood', { broken: 'case "$*" in "compose ps"*) echo "no answer" >&2; exit 1 ;; esac' }), /Nothing was changed/);
  assert.equal(id(home), container, 'the same container goes on');
  assert.deepEqual(copies(home), known);
});

test('goes back when the copy fails or is not complete', async () => {
  const state = { env: home.env(), speaks: 'node' };
  const known = copies(home);
  for (const [broken, message] of [
    ['[ "$1" != cp ] || exit 1', /could not be copied.*Going back/],
    [`[ "$1" != cp ] || { ${DOCKER} "$@" | head -c 100000; exit 0; }`, /copy of your data is not complete/]
  ]) {
    await asBefore(home, state, await change(home, 'blood', { broken }), message);
    assert.deepEqual(copies(home), known, 'no useless copy stays');
  }
  // The second reading differs from the first.
  const flag = path.join(work, 'read-once');
  await asBefore(home, state, await change(home, 'blood', { broken: `if [ "$1" = cp ] && [ -f ${flag} ]; then ${DOCKER} "$@"; echo changed; exit 0; elif [ "$1" = cp ]; then : > ${flag}; fi` }), /not the same as your data/);
  assert.deepEqual(copies(home), known);
});

test('goes back when Blood does not start', async (t) => {
  // A second current version on the same volume: Blood refuses to start next to it.
  const holder = docker('run', '-d', '-v', `${home.volume}:/app/data`, IMAGE, 'flock', '-s', '/app/data/.tagvico.lock', 'sleep', '600').toString().trim();
  t.after(() => docker('rm', '-f', holder));
  const env = home.env();

  await asBefore(home, { env, speaks: 'node' }, await change(home, 'blood', { patience: 40 }), /did not answer\. Going back to the current version[\s\S]*runs again/);
  assert.equal(inVolume(home), 'still here');

  await asBefore(home, { env, speaks: 'node' }, await change(home, 'blood', { patience: 60, started: (run) => {
    if (run.asked || !/Your data was copied/.test(run.text)) return;
    run.asked = true;
    setTimeout(() => run.child.kill('SIGTERM'), 1000);
  } }), /interrupted|did not/);

  home.compose('stop');
  await asBefore(home, { env, speaks: null }, await change(home, 'blood', { patience: 20 }), /stays stopped/);
  home.compose('down');
  await asBefore(home, { env, speaks: null }, await change(home, 'blood', { patience: 20 }), /none is left/);
  assert.equal(id(home), '');
  home.compose('up', '-d');
  await until('the current version', () => speaks(home) === 'node');
});

test('goes back to Blood when the current version does not start', async () => {
  assert.equal((await change(home, 'blood')).code, 0);
  const state = { env: home.env(), speaks: 'blood' };
  await asBefore(home, state, await change(home, 'node', { broken: 'case "$COMPOSE_FILE:$*" in *blood*) ;; *"compose up -d"*) echo "no space left" >&2; exit 1 ;; esac' }), /did not start\. Going back to the Blood version[\s\S]*runs again/);
  assert.equal(inVolume(home), 'still here');
  assert.equal((await change(home, 'node')).code, 0);
});

test('refuses where there is no data', async () => {
  const empty = install(`tagvico-switch-empty-${process.pid}`);
  const env = empty.env();
  await asBefore(empty, { env, speaks: null }, await change(empty, 'blood'), /no Tagvico data/);
  assert.equal(id(empty), '');
  assert.deepEqual(copies(empty), []);
});
