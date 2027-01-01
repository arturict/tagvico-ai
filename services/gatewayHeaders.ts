import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const version = (() => {
  try {
    const metadata = JSON.parse(fs.readFileSync(path.join(/* turbopackIgnore: true */ process.cwd(), 'package.json'), 'utf8'));
    return String(metadata.version || 'unknown');
  } catch {
    return 'unknown';
  }
})();

function isOpenCode(baseURL: unknown): boolean {
  try {
    const { hostname } = new URL(String(baseURL || ''));
    return hostname === 'opencode.ai' || hostname.endsWith('.opencode.ai');
  } catch {
    return false;
  }
}

/**
 * Headers an OpenAI-compatible gateway needs besides the key. OpenCode Go
 * answers every completion without `x-opencode-session` with HTTP 400
 * MissingSessionID and asks clients to name themselves
 * (opencode.ai/v2/docs/console/go, checked 2026-12-31). The session id is a
 * random value per document or chat turn and says nothing about its content.
 */
export function gatewayHeaders(baseURL: unknown, session: string = randomUUID()): Record<string, string> {
  return isOpenCode(baseURL)
    ? { 'User-Agent': `tagvico/${version}`, 'x-opencode-session': session }
    : {};
}
