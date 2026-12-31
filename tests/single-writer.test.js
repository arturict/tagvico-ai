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
  assert.ok(fs.existsSync(path.join(dir, 'data/.tagvico-no-lock')), 'the Blood version finds a mark');
});

test('locks a file it may only read', { skip: !hasFlock || process.getuid?.() === 0 }, (t) => {
  const dir = folder(t);
  const file = path.join(dir, '.tagvico.lock');
  fs.writeFileSync(file, '', { mode: 0o444 });
  const fd = lockFolder(dir, quiet);
  t.after(() => fs.closeSync(fd));
  assert.equal(spawnSync('flock', ['-x', '-n', file, 'true']).status, 1);
  assert.ok(!fs.existsSync(path.join(dir, '.tagvico-no-lock')));
});

test('a mark of a crashed Blood version stops only a start without a lock', { skip: !hasFlock }, (t) => {
  const dir = folder(t);
  const mark = path.join(dir, '.tagvico-blood.running');
  const without = (work) => { const found = process.env.PATH; process.env.PATH = path.join(dir, 'empty'); try { return work(); } finally { process.env.PATH = found; } };
  fs.writeFileSync(mark, '');
  assert.throws(() => without(() => lockFolder(dir, quiet)), /Make sure that the Blood version is stopped, delete .*\.tagvico-blood\.running/);
  assert.ok(!fs.existsSync(path.join(dir, '.tagvico-no-lock')), 'a refused start leaves no mark');
  fs.closeSync(lockFolder(dir, quiet));
  assert.ok(!fs.existsSync(mark), 'with the lock it is certain that Blood does not run');
  assert.equal(without(() => lockFolder(dir, quiet)), null);
});

test('when both start at once without a lock, at least one sees the other', (t) => {
  // Every order in which the two steps of each side can happen: its own mark, then the look.
  const orders = [];
  const mix = (done, a, b) => a + b === 0 ? orders.push(done) : (a && mix([...done, 'node'], a - 1, b), b && mix([...done, 'blood'], a, b - 1));
  mix([], 2, 2);
  assert.equal(orders.length, 6);
  for (const order of orders) {
    const dir = folder(t);
    const steps = { blood: 0, node: 0 };
    let seen = 0;
    const blood = () => {
      if (steps.blood++ === 0) fs.writeFileSync(path.join(dir, '.tagvico-blood.running'), '');
      else if (fs.existsSync(path.join(dir, '.tagvico-no-lock'))) seen += 1;
    };
    // The real code of this version, with Blood's steps put in between its own.
    const [write, exists] = [fs.writeFileSync, fs.existsSync];
    const before = order.indexOf('node');
    const between = order.lastIndexOf('node') - before - 1;
    let looks = 0;
    const found = process.env.PATH;
    process.env.PATH = path.join(dir, 'empty');
    try {
      fs.writeFileSync = (file, ...rest) => {
        if (!String(file).endsWith('.tagvico-no-lock')) return write(file, ...rest);
        for (let i = 0; i < before; i += 1) blood();
        return write(file, ...rest);
      };
      fs.existsSync = (file) => {
        if (String(file).endsWith('.tagvico-blood.running') && ++looks === 2) for (let i = 0; i < between; i += 1) blood();
        return exists(file);
      };
      try { lockFolder(dir, quiet); } catch { seen += 1; }
    } finally {
      fs.writeFileSync = write;
      fs.existsSync = exists;
      process.env.PATH = found;
    }
    while (steps.blood < 2) blood();
    assert.ok(seen >= 1, order.join(' '));
  }
});

test('where no mark can be left, only a folder that Blood used is refused', { skip: process.getuid?.() === 0 }, (t) => {
  const dir = folder(t);
  const found = process.env.PATH;
  t.after(() => { process.env.PATH = found; });
  process.env.PATH = path.join(dir, 'empty');
  fs.chmodSync(dir, 0o555);
  assert.equal(lockFolder(dir, quiet), null, 'as before');
  fs.chmodSync(dir, 0o755);
  fs.writeFileSync(path.join(dir, '.tagvico-blood.json'), '{}');
  fs.chmodSync(dir, 0o555);
  try { assert.throws(() => lockFolder(dir, quiet), /used this data folder/); } finally { fs.chmodSync(dir, 0o755); }
});
