// services/connectionQuestion.ts
//
// What happens after the Paperless address changed: a person says whether it is
// the same Paperless under a new address, or a different one. There is no
// default, because document 12 is another document in another Paperless.

import fs from 'node:fs';
import path from 'node:path';
import documentModel from '../models/document';
import { archiveOf, connectionState } from './paperlessConnection';
import { errorText, PublicError } from './safeError';

const Database = require('better-sqlite3');

export type ConnectionAnswer = 'same' | 'different';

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
    const copy = new Database(file, { readonly: true, fileMustExist: true });
    try {
      if (copy.pragma('integrity_check', { simple: true }) !== 'ok') throw new Error('the copy is damaged');
      if (rowCounts(copy) !== rowCounts(db)) throw new Error('the copy is not complete');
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
 * Answers the open question for this address. "same" keeps every record,
 * "different" lets the records about documents start empty after a verified copy
 * of the database. Both end all work that started before.
 */
export function answerConnectionQuestion(answer: unknown, address: unknown): { status: 'ok'; copy: string | null } {
  if (answer !== 'same' && answer !== 'different') throw new PublicError('Send "answer" as "same" or "different".', 400);
  const state = connectionState();
  if (state.status !== 'changed' || archiveOf(address) !== state.configured) {
    throw new PublicError('This question is not open any more. Load the page again.', 409);
  }
  const copy = answer === 'different' ? verifiedCopy() : null;
  const db = documentModel.getDatabase();
  documentModel.withoutPaperlessGuard(() => db.transaction(() => {
    const { changes } = db.prepare(`UPDATE paperless_identity
      SET address = ?, generation = generation + 1, confirmed_at = CURRENT_TIMESTAMP
      WHERE id = 1 AND address = ? AND generation = ?`).run(state.configured, state.stored, state.generation);
    if (!changes) throw new PublicError('Somebody else answered this question at the same time. Load the page again.', 409);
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
