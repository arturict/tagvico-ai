// services/connectionQuestion.ts
//
// What happens after the Paperless address changed: a person says whether it is
// the same Paperless under a new address, or a different one. There is no
// default, because document 12 is another document in another Paperless.

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import documentModel from '../models/document';
import { archiveOf, connectionState, currentArchive, newConnection } from './paperlessConnection';
import channelSettingsService from './channelSettingsService';
import { resolveDataDirectory } from './dataDirectory';
import { isRetiredApiKey, markCopy, retireEverything } from './retiredCredentials';
import { runtimeEnvironmentValue } from './runtimeEnvironment';
import { errorText, PublicError } from './safeError';
import setupService from './setupService';

const Database = require('better-sqlite3');

export type ConnectionAnswer = 'same' | 'different';

/** What the person saw when answering: both addresses and the connection id. */
export interface ConnectionQuestion { stored?: unknown; address?: unknown; connection?: unknown }

const outdated = () => new PublicError('This question is not open any more, or it is about other addresses now. Reload the page.', 409);

/** Rows per table, to compare the copy with the original. */
function rowCounts(db: { prepare(sql: string): { pluck(): { all(): string[]; get(): number } } }): string {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").pluck().all();
  return tables.map((table) => `${table}:${db.prepare(`SELECT COUNT(*) FROM "${table}"`).pluck().get()}`).join(' ');
}

/** Copies the whole database next to it and opens the copy to check it. Returns its file name. */
function verifiedCopy(): string {
  const db = documentModel.getDatabase();
  const database = documentModel.getDatabasePath();
  const name = `${path.basename(database)}.before-new-paperless-${new Date().toISOString().replace(/[:.]/g, '-')}.bak`;
  const file = path.join(path.dirname(database), name);
  try {
    // Includes what is still in the write-ahead log, which a file copy would miss.
    db.prepare('VACUUM INTO ?').run(file);
    fs.chmodSync(file, 0o600);
    const copy = new Database(file, { fileMustExist: true });
    try {
      if (copy.pragma('integrity_check', { simple: true }) !== 'ok') throw new Error('the copy is damaged');
      if (rowCounts(copy) !== rowCounts(db)) throw new Error('the copy is not complete');
      // Restored one day, it must not accept pages and answers from before.
      copy.prepare('UPDATE paperless_identity SET connection = ? WHERE id = 1').run(newConnection());
      markCopy(copy);
    } finally {
      copy.close();
    }
    return name;
  } catch (error) {
    fs.rmSync(file, { force: true });
    throw new PublicError(`The database could not be copied (${errorText(error)}), so nothing was changed. Check the free disk space and try again.`, 500);
  }
}

export interface ConnectionAnswered {
  status: 'ok';
  /** File name of the database as it was before. */
  copy: string | null;
  /** The new API key, shown this one time. */
  apiKey: string | null;
  /** The old key is refused, but a person has to set the new one: it comes from the environment or could not be saved. */
  apiKeyNeeded: boolean;
}

/**
 * Saves new settings in place of those that belong to the old Paperless. They
 * are retired already, so nothing is accepted again when this fails.
 */
async function replaceRetiredSettings(): Promise<Pick<ConnectionAnswered, 'apiKey' | 'apiKeyNeeded'>> {
  const fromEnvironment = (name: string) => setupService.injectedEnvironmentValue(name) !== undefined;
  const keyRetired = isRetiredApiKey(runtimeEnvironmentValue('API_KEY'));
  const apiKey = keyRetired && !fromEnvironment('API_KEY') ? randomBytes(32).toString('hex') : null;
  try {
    const patch: Record<string, string> = channelSettingsService.withoutRetiredTokens();
    if (apiKey) patch.API_KEY = apiKey;
    // Links to documents would open the old Paperless, unless it is about the new one already.
    const hostOf = (url: string) => { try { return new URL(url).host; } catch { return ''; } };
    const publicUrl = runtimeEnvironmentValue('PAPERLESS_PUBLIC_URL');
    if (publicUrl && !fromEnvironment('PAPERLESS_PUBLIC_URL') && hostOf(publicUrl) !== hostOf(currentArchive())) patch.PAPERLESS_PUBLIC_URL = '';
    if (Object.keys(patch).length) await setupService.savePartialConfig(patch);
    await channelSettingsService.refreshInstallationCredentials();
    fs.rmSync(path.join(resolveDataDirectory(), 'thumb-cache'), { recursive: true, force: true });
  } catch (error) {
    console.error('[ERROR] The settings of the old Paperless could not be replaced. Its API key and tokens stay refused:', errorText(error));
  }
  const saved = apiKey !== null && runtimeEnvironmentValue('API_KEY') === apiKey;
  return { apiKey: saved ? apiKey : null, apiKeyNeeded: keyRetired && !saved };
}

/**
 * Answers the open question the person saw. "same" keeps every record,
 * "different" lets the records about documents start empty after a verified copy
 * of the database, and retires what was set up for the old Paperless. Both end
 * all work, and every page, from before.
 */
export async function answerConnectionQuestion(answer: unknown, seen: ConnectionQuestion): Promise<ConnectionAnswered> {
  if (answer !== 'same' && answer !== 'different') throw new PublicError('Send "answer" as "same" or "different".', 400);
  /** The question that is open right now, if it is the one the person saw. */
  const open = () => {
    const state = connectionState();
    if (state.status !== 'changed' || seen.stored !== state.stored || seen.connection !== state.connection
      || typeof seen.address !== 'string' || archiveOf(seen.address) !== state.configured) throw outdated();
    return state;
  };
  open();
  const copy = answer === 'different' ? verifiedCopy() : null;
  const db = documentModel.getDatabase();
  documentModel.withoutPaperlessGuard(() => db.transaction(() => {
    // Making the copy took a moment. The transaction holds the write lock, so this stays true until it is saved.
    const { configured } = open();
    db.prepare(`UPDATE paperless_identity
      SET address = ?, connection = ?, confirmed_at = CURRENT_TIMESTAMP WHERE id = 1`).run(configured, newConnection());
    // Work that ended with the old address left these behind.
    db.prepare('DELETE FROM processing_status').run();
    if (answer === 'same') return;
    for (const table of documentModel.PAPERLESS_TABLES) db.prepare(`DELETE FROM ${table}`).run();
    retireEverything(db);
    // The people stay, but their Paperless accounts belong to the old one.
    db.prepare('UPDATE household_members SET paperless_user_id = NULL, paperless_token_encrypted = NULL').run();
  }).immediate());
  if (answer === 'same') documentModel.recoverInterruptedWork();
  console.log(`[INFO] Paperless address confirmed as ${answer === 'same' ? 'the same Paperless' : `a different Paperless; the records so far are in ${copy}`}.`);
  return { status: 'ok', copy, ...answer === 'same' ? { apiKey: null, apiKeyNeeded: false } : await replaceRetiredSettings() };
}
