// services/connectionQuestion.ts
//
// What happens after the Paperless address changed: a person says whether it is
// the same Paperless under a new address, or a different one. There is no
// default, because document 12 is another document in another Paperless.

import fs from 'node:fs';
import path from 'node:path';
import documentModel from '../models/document';
import { archiveOf, connectionState, newConnection } from './paperlessConnection';
import { errorText, PublicError } from './safeError';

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
    } finally {
      copy.close();
    }
    return name;
  } catch (error) {
    fs.rmSync(file, { force: true });
    throw new PublicError(`The database could not be copied (${errorText(error)}), so nothing was changed. Check the free disk space and try again.`, 500);
  }
}

/**
 * Answers the open question the person saw. "same" keeps every record,
 * "different" lets the records about documents start empty after a verified copy
 * of the database. Both end all work, and every page, from before.
 */
export function answerConnectionQuestion(answer: unknown, seen: ConnectionQuestion): { status: 'ok'; copy: string | null } {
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
    // The people stay, but their Paperless accounts belong to the old one.
    db.prepare('UPDATE household_members SET paperless_user_id = NULL, paperless_token_encrypted = NULL').run();
  }).immediate());
  if (answer === 'same') documentModel.recoverInterruptedWork();
  console.log(`[INFO] Paperless address confirmed as ${answer === 'same' ? 'the same Paperless' : `a different Paperless; the records so far are in ${copy}`}.`);
  return { status: 'ok', copy };
}
