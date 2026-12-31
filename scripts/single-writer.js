'use strict';

// Keeps this version and the Blood version (blood/) from writing to the same data or the same
// Paperless at the same time. The other half, with the full protocol, is blood/src/guard.blood.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const dotenv = require('dotenv');

const PREFIX = 'tagvico-blood-lease';
const LOOK_MS = 30_000;
// Blood looks at its lease every 15 seconds, so after this many of our looks it has seen the veto.
const KEEP_VETO_LOOKS = 4;

const FOLDER_TAKEN = 'The Blood version of Tagvico is using this data folder. Stop it first; two versions must never write to the same data.';
const PAPERLESS_TAKEN = 'The Blood version of Tagvico is using this Paperless. Stop it first; two versions must never write to the same Paperless. If it crashed, its claim ends by itself within 12 minutes.';

const dataFolder = (env = process.env) => env.TAGVICO_DATA_DIR || path.join(process.cwd(), 'data');

/**
 * Takes a shared lock on the data folder. The kernel ties it to the returned descriptor and to
 * every process that inherits it. Returns null where locks are not available; as before this
 * guard existed, Tagvico then starts without one.
 */
function lockFolder(folder, log = console) {
  let fd;
  try {
    fs.mkdirSync(folder, { recursive: true });
    fd = fs.openSync(path.join(folder, '.tagvico.lock'), 'a+');
  } catch (error) {
    log.warn(`[GUARD] No lock on the data folder: ${error.message}`);
    return null;
  }
  const { status, error } = spawnSync('flock', ['-s', '-n', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] });
  if (status === 0) return fd;
  fs.closeSync(fd);
  if (status === 1) throw new Error(FOLDER_TAKEN);
  log.warn(`[GUARD] No lock on the data folder: ${error ? error.message : `flock ended with ${status}`}`);
  return null;
}

/** The Paperless in effect: a value from the host wins over the one saved by Setup or Settings. */
function connection(folder, env = process.env) {
  let saved = {};
  try { saved = dotenv.parse(fs.readFileSync(path.join(folder, '.env'))); } catch { /* not set up yet */ }
  const value = (name) => (env[name] || '').trim() || (saved[name] || '').trim();
  const url = value('PAPERLESS_API_URL').replace(/\/+$/, '');
  const token = value('PAPERLESS_API_TOKEN');
  return url && token ? { url: /\/api$/i.test(url) ? url : `${url}/api`, token } : null;
}

function ownName(folder) {
  try { return fs.readFileSync(path.join(folder, '.tagvico-instance'), 'utf8').trim(); } catch { return ''; }
}

async function ask({ url, token }, method, route, body) {
  const response = await fetch(`${url}${route}`, {
    method,
    headers: { authorization: `Token ${token}`, accept: 'application/json; version=9', ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(4000)
  });
  if (!response.ok) throw new Error(`Paperless answered ${response.status}`);
  return { now: Date.parse(response.headers.get('date')) / 1000, data: response.status === 204 ? null : await response.json() };
}

/**
 * Looks for Blood leases. The first look at a Paperless refuses when Blood already has it. Later
 * looks mean this version was here first, so a new lease is answered with a veto and Blood stops.
 */
function watcher(folder, { env = process.env, log = console, locked = true } = {}) {
  let known = '';
  const vetoes = new Map();
  return async function look() {
    const api = connection(folder, env);
    if (!api) return;
    const { now, data } = await ask(api, 'GET', `/tags/?name__istartswith=${PREFIX}&page_size=100`);
    // Only the lock proves that a lease from this very folder was left behind.
    const mine = locked ? ownName(folder) : '';
    for (const tag of data.results || []) {
      const [prefix, who, until, ...rest] = tag.name.split(' ');
      if (prefix !== PREFIX || !until || rest.length) continue;
      if (until === 'veto') {
        const looks = (vetoes.get(tag.id) || 0) + 1;
        vetoes.set(tag.id, looks);
        if (looks > KEEP_VETO_LOOKS) await ask(api, 'DELETE', `/tags/${tag.id}/`);
      } else if ((mine && who === mine) || !(Number(until) > now)) {
        await ask(api, 'DELETE', `/tags/${tag.id}/`);
      } else if (known !== api.url) {
        throw Object.assign(new Error(PAPERLESS_TAKEN), { taken: true });
      } else {
        log.warn('[GUARD] A Blood version of Tagvico wants this Paperless. Telling it to stop.');
        await ask(api, 'PATCH', `/tags/${tag.id}/`, { name: `${PREFIX} ${who} veto` });
      }
    }
    known = api.url;
  };
}

/** Refuses with an error, or returns the descriptor to pass on and `watch(stop)` for afterwards. */
async function claim(env = process.env, log = console) {
  const folder = dataFolder(env);
  const fd = lockFolder(folder, log);
  const look = watcher(folder, { env, log, locked: fd !== null });
  // Paperless may start after Tagvico; the first look that works then decides.
  const tried = async () => {
    try { await look(); } catch (error) { if (error.taken) throw error; }
  };
  await tried();
  const watch = (stop) => setInterval(() => tried().catch((error) => stop(error)), LOOK_MS).unref();
  return { fd, watch };
}

module.exports = { claim, lockFolder, watcher };
