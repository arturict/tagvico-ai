'use strict';

// Keeps this version and the Blood version (blood/) away from the same data folder at the same
// time. Both lock one file: this version shared, Blood alone, so whichever comes second does not
// start. Nothing here asks or changes Paperless; see blood/src/guard.blood for that side.
//
// This version has to start on every system, also where it gets no lock. Then two files take the
// place of the lock: it leaves UNLOCKED and refuses while RUNNING is there, and Blood leaves
// RUNNING and refuses while UNLOCKED is there. Each one writes its own file first and looks for
// the other after that, so when both start at once, at least one sees the other.

const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { spawnSync } = require('node:child_process');

const TAKEN = 'The Blood version of Tagvico is using this data folder. Stop it first; two versions must never write to the same data.';
// A code flock does not use itself, so that no other trouble looks like a taken folder.
const CONFLICT = 75;
/** Left by Blood while it runs. After a crash it stays. */
const RUNNING = '.tagvico-blood.running';
/** Left by Blood for good once it used the folder. */
const USED = '.tagvico-blood.json';
/** Left by this version for good once it started without a lock. */
const UNLOCKED = '.tagvico-no-lock';

/** An existing file is only read, because that is enough for a shared lock and works more often. */
function openLock(file) {
  try { return fs.openSync(file, 'r'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return fs.openSync(file, 'a+');
}

/** Starts without a lock only where Blood cannot be running, and keeps Blood out from now on. */
function markFolder(folder) {
  const there = (name) => fs.existsSync(path.join(folder, name));
  const refuse = (why) => { throw new Error(`${why} Tagvico could not lock the data folder, so it cannot find out by itself. Make sure that the Blood version is stopped, delete ${path.join(folder, RUNNING)} and start again.`); };
  if (there(RUNNING)) refuse('The Blood version of Tagvico is using this data folder, or it ended without cleaning up.');
  try {
    fs.writeFileSync(path.join(folder, UNLOCKED), 'Tagvico started here without a lock. The Blood version refuses this folder until this file is deleted.\n', { flag: 'a' });
  } catch {
    // A folder that takes neither a lock nor a file from us. Where Blood never ran, Tagvico starts
    // as it always did. Blood then still notices it by the open database (setup.blood), except in
    // the moment before that is open, and only at its very first start here.
    if (!there(UNLOCKED) && there(USED)) throw new Error(`The Blood version of Tagvico used this data folder, and Tagvico can neither lock it nor write to it. Check the permissions of ${folder}.`);
  }
  if (there(RUNNING)) refuse('The Blood version of Tagvico started at the same moment.');
}

/**
 * Takes a shared lock on the data folder. The kernel ties it to the returned descriptor and to
 * every process that inherits it. Throws only when Blood uses the folder. Returns null where
 * locks are not available: Tagvico then starts without one, as it did before this lock existed.
 */
function lockFolder(folder, log = console) {
  let fd;
  let trouble;
  try {
    fs.mkdirSync(folder, { recursive: true });
    fd = openLock(path.join(folder, '.tagvico.lock'));
    const { status, error } = spawnSync('flock', ['-s', '-n', '-E', String(CONFLICT), '3'], { stdio: ['ignore', 'ignore', 'ignore', fd], timeout: 5000 });
    if (status === 0) {
      // Blood writes this only while it has the folder for itself, so what is left is from a crash.
      try { fs.rmSync(path.join(folder, RUNNING), { force: true }); } catch { /* the next start tries again */ }
      return fd;
    }
    trouble = status === CONFLICT ? null : error?.message || `flock ended with ${status}`;
  } catch (error) {
    trouble = error.message;
  }
  if (fd !== undefined) fs.closeSync(fd);
  if (trouble === null) throw new Error(TAKEN);
  markFolder(folder);
  log.warn(`[START] No lock on the data folder: ${trouble}`);
  return null;
}

/**
 * Every folder this version is about to keep data in, found by the function that also places the
 * database. Usually that is one. Without TAGVICO_DATA_DIR from the host, the two processes take it
 * from data/.env, and the web process from a .env beside the program first, so there can be more.
 */
function dataFolders() {
  const { resolveDataDirectory } = require('../dist/services/dataDirectory');
  const first = resolveDataDirectory();
  if (process.env.TAGVICO_DATA_DIR?.trim()) return [first];
  const host = { ...process.env };
  const folder = (value) => {
    if (!value?.trim()) return [];
    process.env.TAGVICO_DATA_DIR = value;
    return [resolveDataDirectory()];
  };
  const found = [first];
  try {
    found.push(...folder(require('dotenv').parse(fs.readFileSync(path.join(first, '.env'))).TAGVICO_DATA_DIR));
  } catch { /* nothing is saved yet */ }
  try {
    delete process.env.TAGVICO_DATA_DIR;
    createRequire(require.resolve('next/package.json'))('@next/env').loadEnvConfig(process.cwd(), false, { info() {}, error() {} }, true);
    found.push(...folder(process.env.TAGVICO_DATA_DIR));
  } catch { /* Next then reads no such file either */ }
  for (const name of Object.keys(process.env)) if (!(name in host)) delete process.env[name];
  Object.assign(process.env, host);
  return [...new Set(found)];
}

/** Locks all of them, and returns the descriptors that hold the locks. */
const lockDataFolders = (log = console) => dataFolders().map((folder) => lockFolder(folder, log)).filter((fd) => fd !== null);

module.exports = { dataFolders, lockDataFolders, lockFolder };
