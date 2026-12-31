import fs from 'node:fs';
import path from 'node:path';
import { resolveDataDirectory } from './dataDirectory';
import { errorText as errorMessage } from './safeError';

/**
 * Settings are saved by the web process into the shared data directory's .env.
 * The backend process hosts the bots and the Paperless client, so it has to
 * notice those saves. This module polls the file (as the scan scheduler does),
 * reloads the runtime configuration, drops the cached Paperless client when its
 * URL or token changed, and tells the registered listeners (the bots) to
 * reconcile with the new settings.
 *
 * It polls instead of using fs.watchFile because the scan scheduler removes
 * every watcher on that file when it registers, which would silently drop ours.
 */

type Listener = () => void | Promise<void>;

const POLL_INTERVAL_MS = 2_000;
const listeners = new Set<Listener>();
let timer: ReturnType<typeof setInterval> | null = null;
let lastSignature = '';
let paperlessSignature = '';
let running = false;

function signature(): string {
  try {
    const stats = fs.statSync(path.join(resolveDataDirectory(), '.env'));
    return `${stats.mtimeMs}:${stats.size}`;
  } catch {
    return '';
  }
}

function currentPaperlessSignature(): string {
  const config = require('../config/config');
  return `${config.paperless?.apiUrl || ''}|${config.paperless?.apiToken || ''}`;
}

export async function reconcile(): Promise<void> {
  if (running) return;
  running = true;
  try {
    const setupService = require('./setupService');
    setupService.reloadRuntimeConfig();
    require('./paperlessConnection').noteConnection();
    const nextPaperless = currentPaperlessSignature();
    if (nextPaperless !== paperlessSignature) {
      paperlessSignature = nextPaperless;
      // The client is created once from the URL and token that were current at
      // that moment; without a reset a saved connection change would be ignored
      // until the next restart.
      require('./paperlessService').reset();
    }
    require('./providerRuntimeResolver').resetRuntimeServices();
    for (const listener of listeners) {
      try {
        await listener();
      } catch (error) {
        console.warn('[Settings] Could not apply saved settings:', errorMessage(error));
      }
    }
  } finally {
    running = false;
  }
}

/**
 * Applies settings saved since the last look right now. A scan calls this
 * first: someone who switches to "Review first" and starts a scan at once must
 * not get automatic writes because the next poll is still a second away.
 */
export function applySavedSettings(): void {
  const next = signature();
  if (next === lastSignature) return;
  lastSignature = next;
  // The configuration is reloaded before the first await; bots may take longer.
  void reconcile();
}

/** Starts watching once; later calls only add the listener. */
export function onSettingsChange(listener: Listener): () => void {
  listeners.add(listener);
  if (!timer) {
    lastSignature = signature();
    paperlessSignature = currentPaperlessSignature();
    timer = setInterval(applySavedSettings, POLL_INTERVAL_MS);
    timer.unref?.();
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size && timer) {
      clearInterval(timer);
      timer = null;
    }
  };
}

const settingsRuntimeSync = { applySavedSettings, onSettingsChange, reconcile };
export default settingsRuntimeSync;
module.exports = settingsRuntimeSync;
