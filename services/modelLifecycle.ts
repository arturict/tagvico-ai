import { bareModelId } from './openaiModelParameters';

/**
 * Models people may still have saved that their provider switched off or will
 * switch off. Tagvico never replaces a saved choice; it only says what happened
 * and names the replacement the provider recommends.
 *
 * Sources, all checked 2026-12-31:
 * - OpenAI API: developers.openai.com/api/docs/deprecations
 * - ChatGPT sign-in (Codex): developers.openai.com/codex/models
 * - GitHub Copilot: docs.github.com/copilot/reference/ai-models/supported-models
 * - Ollama Cloud: docs.ollama.com/cloud/model-lifecycle
 * - OpenCode Go: opencode.ai/inference/go/v1/models no longer lists the model
 */
type Retirement = { models: string[]; date: string | null; replacement: string };

const RETIREMENTS: Record<string, Retirement[]> = {
  openai: [
    { models: ['gpt-5-chat-latest', 'gpt-5-codex', 'gpt-5.1-chat-latest', 'gpt-5.1-codex', 'gpt-5.1-codex-max', 'gpt-5.2-codex'], date: '2026-07-23', replacement: 'gpt-6.2-sol' },
    { models: ['gpt-5.1-codex-mini'], date: '2026-07-23', replacement: 'gpt-6.1-terra' },
    { models: ['gpt-5.2-chat-latest', 'gpt-5.3-chat-latest'], date: '2026-08-10', replacement: 'gpt-6.2-sol' },
    { models: ['gpt-3.5-turbo', 'o4-mini'], date: '2026-10-23', replacement: 'gpt-6.1-terra' },
    { models: ['gpt-4', 'gpt-4-turbo', 'gpt-4o-2024-05-13', 'o1', 'o3-mini'], date: '2026-10-23', replacement: 'gpt-6.2-sol' },
    { models: ['gpt-4.1-nano'], date: '2026-10-23', replacement: 'gpt-6-luna' },
    { models: ['gpt-5', 'gpt-5-pro', 'o3', 'o3-pro'], date: '2026-12-11', replacement: 'gpt-6.2-sol' },
    { models: ['gpt-5-mini'], date: '2026-12-11', replacement: 'gpt-6.1-terra' },
    { models: ['gpt-5-nano'], date: '2026-12-11', replacement: 'gpt-6-luna' },
    { models: ['gpt-4o', 'gpt-4o-mini', 'gpt-4.1', 'gpt-4.1-mini'], date: '2027-01-14', replacement: 'gpt-6-luna' },
    { models: ['gpt-5.4-nano'], date: '2027-04-01', replacement: 'gpt-6-luna' },
    { models: ['gpt-5.1', 'gpt-5.3-codex'], date: '2027-04-01', replacement: 'gpt-6.2-sol' }
  ],
  codex: [
    { models: ['gpt-5.4-mini'], date: '2026-08-31', replacement: 'gpt-6-luna' },
    { models: ['gpt-5.4'], date: '2026-08-31', replacement: 'gpt-6-sol' },
    { models: ['gpt-5.3-codex-spark'], date: '2026-09-14', replacement: 'gpt-6-luna' },
    { models: ['gpt-5.5'], date: '2026-10-14', replacement: 'gpt-6.2-sol' },
    { models: ['gpt-5.6-sol'], date: '2026-12-02', replacement: 'gpt-6.2-sol' },
    { models: ['gpt-5.6-terra'], date: '2026-12-02', replacement: 'gpt-6.1-terra' }
  ],
  copilot: [
    { models: ['gpt-5-mini', 'gpt-5.4-mini'], date: '2026-10-19', replacement: 'gpt-6-luna' },
    { models: ['gpt-5.4', 'gpt-5.5'], date: '2026-10-19', replacement: 'gpt-6.2-sol' },
    { models: ['gpt-5.6-terra'], date: '2026-11-16', replacement: 'gpt-6.1-terra' }
  ],
  'ollama-cloud': [
    { models: ['gemini-3-flash-preview'], date: '2026-07-15', replacement: 'minimax-m3' },
    { models: ['glm-4.7', 'glm-5'], date: '2026-07-15', replacement: 'glm-5.2' },
    { models: ['gemma3:4b', 'gemma3:12b', 'gemma3:27b'], date: '2026-07-15', replacement: 'gemma4:31b' },
    { models: ['deepseek-v3.1:671b', 'deepseek-v3.2'], date: '2026-07-15', replacement: 'deepseek-v4.1-flash' },
    { models: ['kimi-k2.5'], date: '2026-07-31', replacement: 'kimi-k2.6' },
    { models: ['qwen3.5:397b'], date: '2026-09-25', replacement: 'glm-5.3' },
    { models: ['glm-5.1'], date: '2026-09-25', replacement: 'glm-5.2' }
  ],
  opencode: [
    { models: ['deepseek-v4-flash', 'glm-5.2', 'kimi-k2.7-code'], date: null, replacement: 'glm-5.3-flash' }
  ]
};

const NAMES: Record<string, string> = {
  openai: 'the OpenAI API',
  codex: 'Codex with ChatGPT sign-in',
  copilot: 'GitHub Copilot',
  'ollama-cloud': 'Ollama Cloud',
  opencode: 'OpenCode Go'
};

export type ModelNotice = { retired: boolean; date: string | null; replacement: string; message: string };

/** What a person should know about the model they saved, or null. */
export function modelNotice(provider: unknown, model: unknown, now = new Date()): ModelNotice | null {
  const id = String(provider || '');
  const saved = String(model || '').trim();
  // Ollama tags carry meaning; "-cloud" and ":cloud" only choose the hosted copy.
  const bare = bareModelId(saved).replace(/[-:]cloud$/, '');
  const undated = bare.replace(/-\d{4}-\d{2}-\d{2}$/, '');
  const entries = RETIREMENTS[id] || [];
  const entry = entries.find((candidate) => candidate.models.includes(bare))
    || entries.find((candidate) => candidate.models.includes(undated));
  if (!entry) return null;
  const retired = !entry.date || entry.date <= now.toISOString().slice(0, 10);
  const what = !entry.date ? `is no longer offered by ${NAMES[id]}`
    : retired ? `was switched off by ${NAMES[id]} on ${entry.date}`
      : `will be switched off by ${NAMES[id]} on ${entry.date}`;
  return {
    retired,
    date: entry.date,
    replacement: entry.replacement,
    message: `${saved} ${what}. Choose ${entry.replacement} or another model under Settings → Providers.`
  };
}
