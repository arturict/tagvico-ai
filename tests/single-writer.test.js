'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { lockFolder } = require('../scripts/single-writer');

const quiet = { warn() {} };
const hasFlock = spawnSync('flock', ['--version']).status === 0;

function folder(t) {
  const made = fs.mkdtempSync(path.join(os.tmpdir(), 'tagvico-writer-'));
  t.after(() => fs.rmSync(made, { recursive: true, force: true }));
  return made;
}

test('refuses a data folder that the Blood version holds, and keeps Blood out', { skip: !hasFlock }, async (t) => {
  const dir = folder(t);
  const file = path.join(dir, '.tagvico.lock');
  const blood = spawn('flock', ['-x', file, 'sh', '-c', 'echo ready; read _'], { stdio: ['pipe', 'pipe', 'ignore'] });
  await new Promise((resolve) => blood.stdout.once('data', resolve));
  assert.throws(() => lockFolder(dir, quiet), /using this data folder/);
  blood.stdin.end('\n');
  await new Promise((resolve) => blood.once('exit', resolve));
  const fd = lockFolder(dir, quiet);
  t.after(() => fs.closeSync(fd));
  assert.equal(spawnSync('flock', ['-x', '-n', file, 'true']).status, 1, 'Blood is kept out while this version runs');
  const second = lockFolder(dir, quiet);
  assert.notEqual(second, null, 'a second current version starts as before');
  fs.closeSync(second);
});

test('starts without a lock when there is no way to lock', (t) => {
  const dir = folder(t);
  const said = [];
  const log = { warn: (line) => said.push(line) };
  const found = process.env.PATH;
  t.after(() => { process.env.PATH = found; });
  process.env.PATH = path.join(dir, 'empty');
  assert.equal(lockFolder(path.join(dir, 'data'), log), null, 'no flock program');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  for (const code of [1, 64, 66, 71]) {
    fs.writeFileSync(path.join(bin, 'flock'), `#!/bin/sh\nexit ${code}\n`, { mode: 0o755 });
    process.env.PATH = `${bin}:/bin:/usr/bin`;
    assert.equal(lockFolder(path.join(dir, 'data'), log), null, `flock that ends with ${code}`);
  }
  fs.writeFileSync(path.join(dir, 'file'), '');
  assert.equal(lockFolder(path.join(dir, 'file'), log), null, 'a folder that cannot be made');
  assert.equal(said.length, 6);
});
