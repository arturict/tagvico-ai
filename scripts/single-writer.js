'use strict';

// Keeps this version and the Blood version (blood/) away from the same data folder at the same
// time. Both lock one file: this version shared, Blood alone, so whichever comes second does not
// start. Nothing here asks or changes Paperless; see blood/src/guard.blood for that side.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const TAKEN = 'The Blood version of Tagvico is using this data folder. Stop it first; two versions must never write to the same data.';
// A code flock does not use itself, so that no other trouble looks like a taken folder.
const CONFLICT = 75;

/**
 * Takes a shared lock on the data folder. The kernel ties it to the returned descriptor and to
 * every process that inherits it. Throws only when Blood holds the folder. Returns null where
 * locks are not available: Tagvico then starts without one, as it did before this lock existed.
 */
function lockFolder(folder = process.env.TAGVICO_DATA_DIR || path.join(process.cwd(), 'data'), log = console) {
  let fd;
  let trouble;
  try {
    fs.mkdirSync(folder, { recursive: true });
    fd = fs.openSync(path.join(folder, '.tagvico.lock'), 'a+');
    const { status, error } = spawnSync('flock', ['-s', '-n', '-E', String(CONFLICT), '3'], { stdio: ['ignore', 'ignore', 'ignore', fd], timeout: 5000 });
    if (status === 0) return fd;
    trouble = status === CONFLICT ? null : error?.message || `flock ended with ${status}`;
  } catch (error) {
    trouble = error.message;
  }
  if (fd !== undefined) fs.closeSync(fd);
  if (trouble === null) throw new Error(TAKEN);
  log.warn(`[START] No lock on the data folder: ${trouble}`);
  return null;
}

module.exports = { lockFolder };
