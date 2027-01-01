// services/retiredCredentials.ts
//
// A workflow in the old Paperless still knows the address and the API key of
// this Tagvico after somebody chose "a different Paperless", and the bots still
// hold the Paperless tokens of the old one. Document 12 of the old archive must
// not become document 12 of the new one, so everything of that kind that was
// set up at that moment is retired: it is never accepted or sent again.
//
// The table retired_credentials keeps digests only. Two of its rows are no
// digests: SWITCHED says when a person last chose a different Paperless, and
// RESTORED exists only inside the copy that is made then. Whoever goes back to
// the copy keeps the settings of the Paperless they are leaving, so the first
// start with it retires those.

import { createHash } from 'node:crypto';
import channelStatusService, { CHANNEL_ENVIRONMENT } from './channelStatusService';
import { ConnectionChangedError, currentConnection } from './paperlessConnection';
import { runtimeEnvironmentValue, savedEnvironmentValue } from './runtimeEnvironment';

interface Statement { run(...values: unknown[]): unknown; pluck(): { get(...values: unknown[]): unknown; all(): unknown[] } }
interface Database { prepare(sql: string): Statement }
type Kind = 'api-key' | 'paperless-token';

const SWITCHED = 'switched';
const RESTORED = 'restored-copy';

const digest = (kind: Kind, value: string) => createHash('sha256').update(`${kind}:${value}`).digest('hex');

function database(): Database {
  // Loaded late, because the database asks this module when it is opened.
  const loaded = require('../models/document');
  return (loaded.default || loaded).getDatabase();
}

const has = (kind: Kind, value: string) => Boolean(value)
  && database().prepare('SELECT 1 FROM retired_credentials WHERE digest = ?').pluck().get(digest(kind, value)) === 1;

const write = (db: Database, name: string) => db.prepare(`INSERT INTO retired_credentials (digest, retired_at) VALUES (?, ?)
  ON CONFLICT (digest) DO UPDATE SET retired_at = excluded.retired_at`).run(name, Date.now());

/** When a person last chose "a different Paperless", in milliseconds, or null when nobody ever did. */
export function lastSwitch(): number | null {
  const at = database().prepare('SELECT retired_at FROM retired_credentials WHERE digest = ?').pluck().get(SWITCHED);
  return typeof at === 'number' ? at : null;
}

/** Whether something was sent for the Paperless before the last switch. `sentAt` is in milliseconds. */
export function sentBeforeSwitch(sentAt: number): boolean {
  const at = lastSwitch();
  return at !== null && sentAt <= at;
}

export const isRetiredApiKey = (key: unknown): boolean => typeof key === 'string' && has('api-key', key);

/** While a token is the saved one for the configured Paperless, it works: a person chose it for this one. */
export const isRetiredPaperlessToken = (token: string): boolean => token !== currentConnection().token && has('paperless-token', token);

export function assertUsablePaperlessToken(token: string): void {
  if (isRetiredPaperlessToken(token)) {
    throw new ConnectionChangedError('This person\'s Paperless token belongs to the Paperless that was connected before. Add a new one in Settings under People & security, or in TELEGRAM_USERS_JSON or DISCORD_USERS_JSON if the list is set there.');
  }
}

/** A person entered this token again and the connected Paperless accepted it. */
export function useTokenAgain(token: string): void {
  database().prepare('DELETE FROM retired_credentials WHERE digest = ?').run(digest('paperless-token', token));
}

function memberTokens(db: Database): string[] {
  const { decryptSecret } = require('./secretBox') as typeof import('./secretBox');
  return db.prepare('SELECT paperless_token_encrypted FROM household_members WHERE paperless_token_encrypted IS NOT NULL').pluck().all()
    .flatMap((encrypted) => {
      try { return [decryptSecret(String(encrypted))]; } catch { return []; } // Nobody can use it either.
    });
}

/** Retires the API key and every Paperless token the bots act with, from the environment and from Settings. */
function retireSettings(db: Database, except: string[] = []): void {
  const both = (name: string) => [runtimeEnvironmentValue(name), savedEnvironmentValue(name)];
  const tokens = [CHANNEL_ENVIRONMENT.telegram.users, CHANNEL_ENVIRONMENT.discord.users]
    .flatMap(both).flatMap(channelStatusService.allowlistTokens);
  for (const key of both('API_KEY').filter(Boolean)) write(db, digest('api-key', key));
  for (const token of tokens.filter((entry) => !except.includes(entry))) write(db, digest('paperless-token', token));
  write(db, SWITCHED);
}

/** Part of the answer "a different Paperless", before the people lose their old tokens. */
export function retireEverything(db: Database): void {
  retireSettings(db);
  for (const token of memberTokens(db)) write(db, digest('paperless-token', token));
}

/** Marks the copy, so that its first start retires what is set up for another Paperless by then. */
export const markCopy = (copy: Database): void => void write(copy, RESTORED);

/** Runs when the database is opened, in its transaction. */
export function prepareRetiredCredentials(db: Database & { exec(sql: string): unknown }): void {
  db.exec('CREATE TABLE IF NOT EXISTS retired_credentials (digest TEXT PRIMARY KEY, retired_at INTEGER NOT NULL)');
  if (!db.prepare('SELECT 1 FROM retired_credentials WHERE digest = ?').pluck().get(RESTORED)) return;
  // The people's own tokens came back with the copy and belong to its Paperless.
  retireSettings(db, memberTokens(db));
  db.prepare('DELETE FROM retired_credentials WHERE digest = ?').run(RESTORED);
}
