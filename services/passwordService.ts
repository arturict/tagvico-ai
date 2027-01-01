import bcrypt from 'bcryptjs';

const COST = 15;
// A well-formed hash that belongs to no password.
const NOBODY = `$2b$${COST}$${'.'.repeat(53)}`;

export function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, COST);
}

const MAX_WAITING = 20;
let waiting = 0;
let last: Promise<unknown> = Promise.resolve();

/** True when so many checks wait that another one should be refused. */
export function passwordChecksBusy(): boolean {
  return waiting >= MAX_WAITING;
}

/**
 * Whether the password belongs to the stored hash. Without a stored hash it
 * does the same work and says no: a quick answer would tell a stranger that
 * the username does not exist. One check takes seconds of processor time, so
 * they run one after the other and the rest of the app stays usable.
 */
export async function passwordMatches(password: unknown, storedHash?: string | null): Promise<boolean> {
  waiting += 1;
  const check = last.then(() => bcrypt.compare(String(password ?? ''), storedHash || NOBODY));
  last = check.catch(() => false);
  try {
    const matches = await check;
    return Boolean(storedHash) && matches;
  } finally {
    waiting -= 1;
  }
}
