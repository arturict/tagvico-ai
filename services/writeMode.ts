// services/writeMode.ts
//
// The one place that decides whether Tagvico may change Paperless by itself or
// has to ask first. Scans, webhooks, the bots, the Settings page and the check
// right before each automatic change all read it here.

import fs from 'node:fs';
import path from 'node:path';
import { resolveDataDirectory } from './dataDirectory';
import { currentEnvironmentValue } from './runtimeEnvironment';

const REVIEW_PATH = path.join(resolveDataDirectory(), '.review');
const WRITE_MODES = {
  REVIEW: 'review',
  AUTOMATIC: 'automatic'
} as const;
type WriteMode = typeof WRITE_MODES[keyof typeof WRITE_MODES];
type ReviewConfig = Record<string, string>;

/**
 * The write mode a legacy DRY_RUN value asks for, or null when it says nothing.
 * Only a clear "no" switches on automatic writing: an empty or misspelt value
 * must never do that.
 */
function legacyWriteMode(value: unknown): WriteMode | null {
  const text = String(value || '').trim().toLowerCase();
  if (!text) return null;
  return ['false', '0', 'no', 'off'].includes(text) ? WRITE_MODES.AUTOMATIC : WRITE_MODES.REVIEW;
}

function normalizeWriteMode(value: unknown): WriteMode {
  const normalized = String(value || '').trim().toLowerCase();
  return ['automatic', 'auto', 'direct', 'full-access', 'full_access'].includes(normalized)
    ? WRITE_MODES.AUTOMATIC
    : WRITE_MODES.REVIEW;
}

function normalizeReviewConfig(values: ReviewConfig = {}): ReviewConfig {
  const mode = Object.hasOwn(values, 'WRITE_MODE')
    ? normalizeWriteMode(values.WRITE_MODE)
    : legacyWriteMode(values.DRY_RUN) || WRITE_MODES.REVIEW;
  return {
    ...values,
    WRITE_MODE: mode,
    DRY_RUN: mode === WRITE_MODES.REVIEW ? 'true' : 'false'
  };
}

function loadReviewConfig(): ReviewConfig {
  if (!fs.existsSync(REVIEW_PATH)) return normalizeReviewConfig();
  const values: ReviewConfig = {};
  String(fs.readFileSync(REVIEW_PATH, 'utf8') || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .forEach((line) => {
      const idx = line.indexOf('=');
      if (idx === -1) return;
      const key = line.slice(0, idx).trim();
      const value = line.slice(idx + 1).trim();
      if (key) values[key] = value;
    });
  return normalizeReviewConfig(values);
}

function writeReviewConfig(payload: ReviewConfig = {}) {
  fs.mkdirSync(path.dirname(REVIEW_PATH), { recursive: true });
  const normalizedPayload = { ...payload };
  if (Object.hasOwn(normalizedPayload, 'WRITE_MODE')) {
    normalizedPayload.WRITE_MODE = normalizeWriteMode(normalizedPayload.WRITE_MODE);
  } else if (Object.hasOwn(normalizedPayload, 'DRY_RUN')) {
    normalizedPayload.WRITE_MODE = legacyWriteMode(normalizedPayload.DRY_RUN) || WRITE_MODES.REVIEW;
  }
  const merged = normalizeReviewConfig({ ...loadReviewConfig(), ...normalizedPayload });
  const body = [
    '# Tagvico AI write behavior',
    '# WRITE_MODE=review queues suggestions for approval.',
    '# WRITE_MODE=automatic writes validated metadata directly to Paperless-ngx.',
    '# DRY_RUN is retained for backwards compatibility.'
  ];
  for (const [key, value] of Object.entries(merged)) body.push(`${key}=${value}`);
  fs.writeFileSync(REVIEW_PATH, `${body.join('\n')}\n`);
  return merged;
}

/**
 * The write mode that applies at this moment. It reads the saved settings
 * itself, because the web process saves them and a long scan must notice.
 */
function getWriteMode(): WriteMode {
  const configured = currentEnvironmentValue('TAGVICO_WRITE_MODE');
  if (configured !== undefined) return normalizeWriteMode(configured);
  return legacyWriteMode(currentEnvironmentValue('DRY_RUN')) || loadReviewConfig().WRITE_MODE as WriteMode;
}

function isReviewModeEnabled() {
  return getWriteMode() === WRITE_MODES.REVIEW;
}

export { REVIEW_PATH, WRITE_MODES, normalizeWriteMode, loadReviewConfig, writeReviewConfig, getWriteMode, isReviewModeEnabled };
