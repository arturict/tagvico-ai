import 'server-only';
import type { CompanionModelSelection } from '../../../../contracts/companion';
import providerRegistry from '../../../../services/providerRegistry';
import { runtimeEnvironmentValue } from '../../../../services/runtimeEnvironment';

// eslint-disable-next-line @typescript-eslint/no-require-imports -- config is a CommonJS module
const config = require('../../../../config/config');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- CommonJS module
const { normalizeProvider } = require('../../../../services/providerCatalogService');

/** The saved model of a provider. The older AI_MODEL belongs to the active one only. */
function savedModel(providerId: string, fallback: string): string {
  const definition = providerRegistry.getProviderDefinition(providerId);
  if (!definition) return fallback;
  const active = normalizeProvider(runtimeEnvironmentValue('AI_PROVIDER', config.aiProvider)) === providerId;
  const keys = [definition.modelEnvironmentKey, ...(definition.legacyModelEnvironmentKeys || [])]
    .filter((key) => key !== 'AI_MODEL' || active);
  return keys.map((key) => runtimeEnvironmentValue(key)).find(Boolean) || fallback;
}

export function runtimeConfiguration(selection?: CompanionModelSelection | null) {
  const provider = String(selection?.providerInstanceId || runtimeEnvironmentValue(
    'COMPANION_PROVIDER',
    runtimeEnvironmentValue('AI_PROVIDER', config.aiProvider || 'opencode')
  )).toLowerCase();
  const selectedModel = selection?.modelId;
  if (provider === 'chatgpt') return { provider: 'chatgpt' as const, model: selectedModel || savedModel('chatgpt', config.chatgpt.model) };
  if (provider === 'codex') return { provider: 'codex' as const, model: selectedModel || savedModel('codex', config.codex.model) };
  if (provider === 'copilot') return { provider: 'copilot' as const, model: selectedModel || savedModel('copilot', config.copilot.model) };
  if (provider === 'ollama' || provider === 'ollama-cloud') return {
    provider: provider as 'ollama' | 'ollama-cloud',
    baseURL: provider === 'ollama-cloud'
      ? runtimeEnvironmentValue('OLLAMA_CLOUD_API_URL', 'https://ollama.com')
      : runtimeEnvironmentValue('OLLAMA_API_URL', config.ollama.apiUrl),
    apiKey: provider === 'ollama-cloud'
      ? runtimeEnvironmentValue('OLLAMA_CLOUD_API_KEY', '')
      : runtimeEnvironmentValue('OLLAMA_API_KEY', ''),
    model: selectedModel || savedModel(provider, provider === 'ollama' ? config.ollama.model : '')
  };
  if (provider === 'openrouter') return {
    provider: 'openrouter' as const,
    baseURL: runtimeEnvironmentValue('OPENROUTER_BASE_URL', config.openrouter.baseUrl),
    apiKey: runtimeEnvironmentValue('OPENROUTER_API_KEY', config.openrouter.apiKey),
    model: selectedModel || savedModel('openrouter', config.openrouter.model)
  };
  if (provider === 'openai') return {
    provider: 'openai' as const,
    apiKey: runtimeEnvironmentValue('OPENAI_API_KEY', config.openai.apiKey),
    model: selectedModel || savedModel('openai', config.openai.model)
  };
  if (provider === 'compatible' || provider === 'custom') return {
    provider: 'compatible' as const,
    baseURL: runtimeEnvironmentValue('COMPATIBLE_BASE_URL', runtimeEnvironmentValue('CUSTOM_BASE_URL', config.compatible.apiUrl)),
    apiKey: runtimeEnvironmentValue('COMPATIBLE_API_KEY', runtimeEnvironmentValue('CUSTOM_API_KEY', config.compatible.apiKey)),
    model: selectedModel || savedModel('compatible', config.compatible.model)
  };
  return {
    provider: 'opencode' as const,
    baseURL: runtimeEnvironmentValue('OPENCODE_BASE_URL', config.opencode.apiUrl),
    apiKey: runtimeEnvironmentValue('OPENCODE_API_KEY', config.opencode.apiKey),
    model: selectedModel || savedModel('opencode', config.opencode.model)
  };
}
