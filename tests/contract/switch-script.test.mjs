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
// Released before the current version asked whether a new address is the same Paperless.
const OLD_IMAGE = process.env.SWITCH_OLD_IMAGE || 'ghcr.io/arturict/tagvico-ai:3.5.1';
const docker = (...args) => execFileSync(DOCKER, args, { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 28 });

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'tagvico-switch-script-'));
const homes = [];

/** Files of the user beside .env, with names a script could take for its own. They stay as they are. */
const NOT_OURS = { '.env.switch': 'the only place of a password\n', '.env.bak': 'another\n', '.env.tmp': 'and one more\n' };
const beside = (home) => Object.fromEntries(fs.readdirSync(home.dir).filter((name) => name.startsWith('.env.')).map((name) => [name, fs.readFileSync(path.join(home.dir, name), 'utf8')]));

/** An installation in its own folder, with a volume name nobody could guess. */
function install(name, { volume = `${name}-somewhere-else`, image = IMAGE, folder } = {}) {
  const dir = path.join(work, name);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'compose.yml'), `name: ${name}
services:
  tagvico-ai:
    image: \${TEST_IMAGE:-${image}}
    pull_policy: missing
    environment:
      TAGVICO_AI_PORT: 3456
      TAGVICO_TELEMETRY_ENDPOINT: http://127.0.0.1:9/${folder ? `\n      TAGVICO_DATA_DIR: ${JSON.stringify(folder)}` : ''}
    volumes: ["data:/app/data"]
volumes:
  data:
    name: ${volume}
`);
  fs.writeFileSync(path.join(dir, '.env'), '# mine\nTZ=Europe/Zurich\nOTHER="a = b"\n', { mode: 0o600 });
  for (const [file, text] of Object.entries(NOT_OURS)) fs.writeFileSync(path.join(dir, file), text);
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
/** The address that the records belong to, as both versions keep it. */
function stored(home) {
  const out = fs.mkdtempSync(path.join(work, 'look-'));
  execFileSync('tar', ['-x', '-C', out, '-f', '-'], { input: docker('cp', `${id(home)}:/app/data`, '-') });
  const db = new DatabaseSync(path.join(out, 'data/documents.db'));
  try { return db.prepare('SELECT address FROM paperless_identity').get()?.address; } finally { db.close(); }
}
const inVolume = (home) => remembered(docker('cp', `${id(home)}:/app/data`, '-'));
const copies = (home) => fs.readdirSync(home.dir).filter((name) => name.startsWith('tagvico-backup-'));

const real = (tool) => execFileSync('sh', ['-c', `command -v ${tool}`]).toString().trim();
/**
 * Runs the script. `broken` is shell code that sees every call of docker first, and `tools` the
 * same for other programs, by name.
 */
function change(home, target, { broken, tools = {}, patience = 90, started, env = {} } = {}) {
  const bin = fs.mkdtempSync(path.join(work, 'bin-'));
  for (const [tool, code] of Object.entries({ ...(broken ? { docker: broken } : {}), ...tools })) fs.writeFileSync(path.join(bin, tool), `#!/bin/sh\n${code}\nexec ${real(tool)} "$@"\n`, { mode: 0o755 });
  const child = spawn(SCRIPT, [target], { cwd: home.dir, env: { ...process.env, ...env, PATH: `${bin}:${process.env.PATH}`, TAGVICO_SWITCH_TIMEOUT: String(patience) } });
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
  assert.equal(fs.statSync(path.join(home.dir, '.env')).mode & 0o777, 0o600);
  assert.deepEqual(beside(home), NOT_OURS, 'no half-written file stays, and none of the user is gone');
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
  assert.deepEqual(beside(home), NOT_OURS);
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
  assert.deepEqual(beside(home), NOT_OURS);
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

/**
 * Every program that takes part in saving the two settings fails at every one of its calls, those
 * that write also after half of their work. `count` numbers the calls.
 */
const count = (file) => `n=$(($(cat ${file} 2>/dev/null || echo 0) + 1)); echo $n > ${file}`;
test('.env is either the old or the new one, wherever saving it fails', async () => {
  // Not the last line, and without an end of line: the easiest things to lose.
  const mine = `COMPOSE_FILE=compose.yml\n${home.env()}LAST=x`;
  const plain = home.env();
  fs.writeFileSync(path.join(home.dir, '.env'), mine);
  try {
    for (const target of ['blood', 'node']) {
      if (target === 'node') assert.equal((await change(home, 'blood')).code, 0);
      const state = { env: home.env(), speaks: target === 'blood' ? 'node' : 'blood' };
      const calls = {};
      // First only count, with a failure at the very end that brings everything back.
      const marks = Object.fromEntries(['mktemp', 'cp', 'awk', 'sed', 'ls', 'mv'].map((tool) => [tool, path.join(work, `${target}-${tool}`)]));
      const mine_ = (tool) => ({ mktemp: '*.env*', cp: '*.env*', awk: '*COMPOSE_FILE*', sed: '*COMPOSE_FILE*', ls: '*.env*', mv: '*.env*' })[tool];
      const only = (tool, code) => `case "$*" in ${mine_(tool)}) ${count(marks[tool])}; ${code} ;; esac`;
      await asBefore(home, state, await change(home, target, { tools: { ...Object.fromEntries(['mktemp', 'cp', 'awk', 'sed', 'ls'].map((tool) => [tool, only(tool, ':')])), mv: only('mv', 'exit 1') } }), /could not be saved\. Going back/);
      for (const [tool, mark] of Object.entries(marks)) { calls[tool] = Number(fs.readFileSync(mark, 'utf8')); assert.ok(calls[tool] > 0, tool); }
      // The last look only happens after "mv" said that it failed.
      calls.sed -= 1;
      for (const tool of ['mktemp', 'cp', 'awk', 'sed', 'ls']) {
        for (let at = 1; at <= calls[tool]; at += 1) {
          for (const half of ['cp', 'awk'].includes(tool) ? [false, true] : [false]) {
            fs.rmSync(marks[tool]);
            const code = !half ? 'exit 1' : tool === 'cp' ? 'head -c 20 "$2" > "$3"; exit 1' : `${real(tool)} "$@" | head -c 20; exit 1`;
            const result = await change(home, target, { tools: { [tool]: only(tool, `[ $n != ${at} ] || { ${code}; }`) } });
            await asBefore(home, state, result, /Nothing was changed|Going back/);
          }
        }
      }
      // It cannot be written completely.
      await asBefore(home, state, await change(home, target, { tools: { awk: `case "$*" in *COMPOSE_FILE*) ${real('awk')} "$@" | head -c 12; exit 0 ;; esac` } }), /Nothing was changed/);
      // Done, but reported as failed: then it is the new one, and nothing goes back.
      const odd = await change(home, target, { tools: { mv: only('mv', `${real('mv')} "$@"; exit 1`) } });
      assert.equal(odd.code, 0, odd.text);
      assert.equal(speaks(home), target);
      assert.match(await change(home, 'status').then(({ text }) => text), new RegExp(`set to: ${target}`));
      assert.ok(home.env().includes('LAST=x\n') && home.env().startsWith('# mine'), home.env());
    }
  } finally { fs.writeFileSync(path.join(home.dir, '.env'), plain); }
});

test('does not start when .env belongs to somebody else', { skip: process.getuid?.() === 0 }, async () => {
  const state = { env: home.env(), speaks: 'node' };
  const container = id(home);
  // What "cp -p" does with the file of another user: the copy is one's own.
  await asBefore(home, state, await change(home, 'blood', { tools: { ls: 'case "$*" in *.env.??????*) echo "-rw------- 1 4242 4242 1 x"; exit 0 ;; esac' } }), /need to be its owner.*Nothing was changed/);
  assert.equal(id(home), container);
});

test('says in its own words which file it cannot read', { skip: process.getuid?.() === 0 }, async () => {
  const state = { env: home.env(), speaks: 'node' };
  const file = path.join(home.dir, '.env');
  fs.chmodSync(file, 0o000);
  const settings = await change(home, 'blood');
  fs.chmodSync(file, 0o600);
  assert.equal(settings.text, `${file} could not be read. Nothing was changed.\n`);
  // Docker Compose says it first, unless the file goes away right after that.
  const compose = path.join(home.dir, 'compose.yml');
  fs.renameSync(compose, `${compose}.away`);
  fs.writeFileSync(file, `COMPOSE_FILE=compose.yml\n`);
  try {
    const result = await change(home, 'blood', { broken: 'case "$*" in *"config -q"*) exit 0 ;; esac' });
    assert.equal(result.text, "The Compose file compose.yml could not be read. Nothing was changed.\n");
  } finally {
    fs.renameSync(`${compose}.away`, compose);
    fs.writeFileSync(file, state.env);
  }
  await asBefore(home, state, settings, /could not be read/);
});

test('two changes at the same time do not meet', async () => {
  const state = { env: home.env(), speaks: 'node' };
  const container = id(home);
  const first = change(home, 'blood', { broken: 'case "$*" in "compose build"*) sleep 15; exit 1 ;; esac' });
  await new Promise((resolve) => setTimeout(resolve, 8000));
  await asBefore(home, state, await change(home, 'blood'), /Somebody is changing the version right now\. Nothing was changed/);
  await asBefore(home, state, await first, /could not be built/);
  assert.equal(id(home), container);
});

test('finds the data folder the way both versions do, however it is written', async () => {
  const spelled = install(`tagvico-switch-spelled-${process.pid}`, { folder: ' ./data/../data/ ' });
  spelled.compose('up', '-d');
  await until('the current version', () => speaks(spelled) === 'node');
  docker('exec', id(spelled), 'node', '-e', "new (require('node:sqlite').DatabaseSync)('/app/data/documents.db').exec(\"INSERT INTO ignored_documents (document_id, title, reason) VALUES (77, 'x', 'still here')\")");
  const next = () => docker('run', '--rm', '-v', `${spelled.volume}:/app/data`, '-e', 'TAGVICO_DATA_DIR=/app/data', 'tagvico-ai:local-blood', 'timeout', '20', './tagvico');
  assert.throws(next, /already uses this data folder/, 'the lock is where the database is');
  const there = await change(spelled, 'blood');
  assert.equal(there.code, 0, there.text);
  assert.equal(inVolume(spelled), 'still here');
  assert.throws(next, /already uses this data folder/);
  const back = await change(spelled, 'node');
  assert.equal(back.code, 0, back.text);
  assert.equal(inVolume(spelled), 'still here');

  // The settings in the volume send the current version's database somewhere else.
  docker('exec', '-u', '0', id(spelled), 'sh', '-c', 'echo TAGVICO_DATA_DIR=/app/elsewhere >> /app/data/.env');
  const env = spelled.env();
  fs.writeFileSync(path.join(spelled.dir, 'compose.yml'), fs.readFileSync(path.join(spelled.dir, 'compose.yml'), 'utf8').replace(/\n {6}TAGVICO_DATA_DIR.*/, ''));
  spelled.compose('up', '-d');
  await until('the current version', () => speaks(spelled) === 'node');
  await asBefore(spelled, { env, speaks: 'node' }, await change(spelled, 'blood', { patience: 30 }), /names \/app\/elsewhere[\s\S]*Going back to the current version[\s\S]*runs again/);
});

/** Sets another Paperless address in the data folder, as Settings would. */
const address = (home, to) => docker('exec', '-u', '0', id(home), 'sh', '-c', `f=/app/data/.env; grep -v ^PAPERLESS_API_URL= $f > /tmp/env; echo PAPERLESS_API_URL=${to} >> /tmp/env; cat /tmp/env > $f`);
test('goes back only to a version that waits for the answer about the Paperless', async () => {
  const old = install(`tagvico-switch-old-${process.pid}`, { image: OLD_IMAGE });
  old.compose('up', '-d');
  await until('version 3.5.1', () => speaks(old) === 'node');
  docker('exec', id(old), 'sh', '-c', 'echo PAPERLESS_API_URL=http://old.example/api >> /app/data/.env');
  docker('exec', id(old), 'node', '-e', "new (require('node:sqlite').DatabaseSync)('/app/data/documents.db').exec(\"INSERT INTO ignored_documents (document_id, title, reason) VALUES (77, 'x', 'still here')\")");
  assert.equal((await change(old, 'blood')).code, 0);
  // Without a question the old version is fine.
  const fine = await change(old, 'node');
  assert.equal(fine.code, 0, fine.text);
  assert.equal((await change(old, 'blood')).code, 0);

  address(old, 'http://new.example/api');
  const state = { env: old.env(), speaks: 'blood' };
  const container = id(old);
  await asBefore(old, state, await change(old, 'node'), /answer the question there[\s\S]*Nothing was changed/);
  assert.equal(id(old), container, 'Blood was not even stopped');

  // Changed in the last moment, while Blood was being stopped.
  address(old, 'http://old.example/api');
  const flag = path.join(work, 'address-once');
  const broken = `case "$*" in "compose stop"*) if [ ! -f ${flag} ]; then : > ${flag}; ${DOCKER} exec -u 0 $(${DOCKER} ps -q --filter label=com.docker.compose.project=${old.name}) sh -c 'echo PAPERLESS_API_URL=http://new.example/api >> /app/data/.env'; fi ;; esac`;
  await asBefore(old, state, await change(old, 'node', { broken }), /answer the question there[\s\S]*Going back to the Blood version[\s\S]*runs again/);
  // When Blood cannot say, the careful side.
  address(old, 'http://old.example/api');
  await asBefore(old, state, await change(old, 'node', { broken: 'case "$*" in *paperless-connection*) exit 1 ;; esac' }), /Nothing was changed/);

  // The container still sets a key that was made for an earlier Paperless. Only newer versions refuse it.
  address(old, 'http://old.example/api');
  docker('run', '--rm', '-v', `${old.volume}:/app/data`, IMAGE, 'node', '-e', "new (require('node:sqlite').DatabaseSync)('/app/data/documents.db').prepare('INSERT INTO retired_credentials (digest, retired_at) VALUES (?, 1)').run(require('node:crypto').createHash('sha256').update('api-key:key-of-the-old-paperless').digest('hex'))");
  const file = path.join(old.dir, 'compose.yml');
  const plain = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, plain.replace('    environment:\n', '    environment:\n      API_KEY: key-of-the-old-paperless\n'));
  old.compose('up', '-d');
  await until('Blood with the old key', () => speaks(old) === 'blood');
  const withKey = id(old);
  const kept = await change(old, 'node');
  await asBefore(old, state, kept, /made for an earlier Paperless[\s\S]*Nothing was changed/);
  assert.ok(!kept.text.includes('key-of-the-old-paperless'), 'the key itself is not shown');
  assert.equal(id(old), withKey);
  // With another key the old version is fine again.
  fs.writeFileSync(file, plain);
  const without = await change(old, 'node');
  assert.equal(without.code, 0, without.text);
  assert.equal((await change(old, 'blood')).code, 0);

  // A version that asks as well may go on, and the question stays.
  address(old, 'http://new.example/api');
  const updated = await change(old, 'node', { env: { TEST_IMAGE: IMAGE } });
  assert.equal(updated.code, 0, updated.text);
  assert.equal(speaks(old), 'node');
  assert.equal(stored(old), 'http://old.example');
});

test('refuses where there is no data', async () => {
  const empty = install(`tagvico-switch-empty-${process.pid}`);
  const env = empty.env();
  await asBefore(empty, { env, speaks: null }, await change(empty, 'blood'), /no Tagvico data/);
  assert.equal(id(empty), '');
  assert.deepEqual(copies(empty), []);
});
