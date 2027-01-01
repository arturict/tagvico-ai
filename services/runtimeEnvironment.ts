import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { resolveDataDirectory } from './dataDirectory';

const config = require('../config/config');

let saved: { signature: string; values: Record<string, string> } = { signature: '', values: {} };

/** The saved settings. The file is only read again after it changed. */
function savedEnvironment(): Record<string, string> {
  const file = path.join(resolveDataDirectory(), '.env');
  try {
    const { mtimeNs, size, ino } = fs.statSync(file, { bigint: true });
    const signature = `${file}:${mtimeNs}:${size}:${ino}`;
    if (signature !== saved.signature) saved = { signature, values: dotenv.parse(fs.readFileSync(file)) };
    return saved.values;
  } catch {
    return {};
  }
}

/** What is saved in Settings, also when a value from Docker or the host wins over it. */
export const savedEnvironmentValue = (name: string): string => String(savedEnvironment()[name] ?? '').trim();

/**
 * A setting as it applies at this moment, or undefined when it is not set.
 * A value from Docker or the host wins, then the one saved in Settings.
 */
export function currentEnvironmentValue(name: string): string | undefined {
  const injected = config.injectedEnvironment instanceof Set && config.injectedEnvironment.has(name);
  const own = process.env[name];
  // Docker Compose commonly injects optional settings as an empty string.
  // Treat that as "not supplied" so a value saved from Settings remains usable.
  if (injected && String(own ?? '').trim()) return own;
  return savedEnvironment()[name] ?? own;
}

/**
 * Resolve configuration that may have been saved after the web process began.
 * Explicit container/process environment always wins; setup-owned values are
 * re-read from the shared data directory so first-run and Settings changes do
 * not require restarting the separate Next.js process.
 */
export function runtimeEnvironmentValue(name: string, fallback: unknown = '') {
  return String(currentEnvironmentValue(name) ?? fallback ?? '').trim();
}
