import 'server-only';

const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILURES = 10;
const MAX_KEYS = 10_000;
// Next.js may load this module once per route, so the counts live on the process.
const shared = globalThis as typeof globalThis & { tagvicoLoginAttempts?: Map<string, { count: number; startedAt: number }> };
const attempts = shared.tagvicoLoginAttempts ||= new Map();

function keyFor(username: unknown) {
  return String(username || '').trim().toLocaleLowerCase('en-US').slice(0, 100);
}

function prune(now: number) {
  if (attempts.size < MAX_KEYS) return;
  for (const [key, state] of attempts) if (now - state.startedAt >= WINDOW_MS) attempts.delete(key);
  while (attempts.size >= MAX_KEYS) attempts.delete(attempts.keys().next().value as string);
}

/**
 * Counts a sign-in attempt before its password is checked, and returns false
 * when the limit is reached. Checking takes seconds, so counting only the
 * failures afterwards would let any number of attempts in at the same time.
 */
export function takeLoginAttempt(username: unknown, now = Date.now()): boolean {
  const key = keyFor(username);
  const current = attempts.get(key);
  if (!current || now - current.startedAt >= WINDOW_MS) {
    prune(now);
    attempts.set(key, { count: 1, startedAt: now });
    return true;
  }
  if (current.count >= MAX_FAILURES) return false;
  current.count += 1;
  return true;
}

/** Gives an attempt back whose password was never checked. */
export function returnLoginAttempt(username: unknown) {
  const current = attempts.get(keyFor(username));
  if (current && current.count > 0) current.count -= 1;
}

/** The right password was given, so earlier mistakes do not count any more. */
export function clearLoginAttempts(username: unknown) {
  attempts.delete(keyFor(username));
}
