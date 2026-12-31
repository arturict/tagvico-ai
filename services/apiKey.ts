import { createHash, timingSafeEqual } from 'node:crypto';

const digest = (value: string) => createHash('sha256').update(value).digest();

/** Compares in constant time, so the answer time says nothing about the key. */
export function isValidApiKey(candidate: unknown): boolean {
  const expected = process.env.API_KEY;
  if (!expected || typeof candidate !== 'string' || !candidate) return false;
  return timingSafeEqual(digest(candidate), digest(expected));
}
