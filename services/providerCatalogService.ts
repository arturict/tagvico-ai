type ProviderId =
  | 'openrouter'
  | 'ollama'
  | 'ollama-cloud'
  | 'opencode'
  | 'copilot'
  | 'compatible'
  | 'openai'
  | 'chatgpt'
  | 'codex'
  | 'typesafe';
type EnvLike = Record<string, string | undefined>;
const providerRegistryModule = require('./providerRegistry');
const providerRegistry = providerRegistryModule.default || providerRegistryModule;
const PROVIDER_IDS = [
  'openrouter', 'ollama', 'ollama-cloud', 'opencode', 'copilot', 'compatible', 'openai', 'chatgpt', 'codex', 'typesafe'
] as const;

/** What a new installation starts with. Saved choices always win. */
const DEFAULT_MODELS = {
  openrouter: 'openai/gpt-6-luna',
  ollama: 'qwen3.5:4b',
  'ollama-cloud': 'gpt-oss:20b-cloud',
  // Served over Chat Completions with no data retention and without changing the
  // workspace's allowed regions (opencode.ai/v2/docs/console/go, 2026-12-31).
  opencode: 'glm-5.3-flash',
  copilot: 'gpt-6-luna',
  compatible: '',
  openai: 'gpt-6-luna',
  chatgpt: '',
  codex: 'gpt-6-luna',
  typesafe: 'jev-latest'
};

function normalizeOpenAIModel(model?: string) {
  return model?.trim() || DEFAULT_MODELS.openai;
}

function normalizeProvider(provider?: string): ProviderId {
  if (!provider) return 'openrouter';
  if (provider === 'custom') return 'compatible';
  return (PROVIDER_IDS as readonly string[]).includes(provider)
    ? provider as ProviderId
    : 'openrouter';
}

function getDefaultModel(provider?: string) {
  return DEFAULT_MODELS[normalizeProvider(provider)] || '';
}

function getOpenRouterPresets(): Array<{ slug: string; name: string; summary: string; recommended: boolean }> {
  const suggestions: Array<{ id: string; name: string; description?: string }> = providerRegistry.getProviderDefinition('openrouter').suggestedModels;
  return suggestions.map((model) => ({
    slug: model.id,
    name: model.name,
    summary: model.description || '',
    recommended: model.id === DEFAULT_MODELS.openrouter
  }));
}

function getProviderList() {
  return providerRegistry.getProviderDefinitions().map((provider: {
    id: string;
    name: string;
    description: string;
    recommended?: boolean;
    discovery: string;
    manualModelInput: boolean;
  }) => ({
    id: provider.id,
    name: provider.name,
    description: provider.description,
    recommended: Boolean(provider.recommended),
    supportsModelDiscovery: provider.discovery !== 'manual',
    supportsCustomModelSlug: provider.manualModelInput
  }));
}

function getPresetBySlug(slug?: string) {
  return getOpenRouterPresets().find((preset) => preset.slug === slug) || null;
}

/** The model saved for the active provider, or '' when none is. */
function getConfiguredModel(env: EnvLike = process.env): string {
  const definition = providerRegistry.getProviderDefinition(normalizeProvider(env.AI_PROVIDER));
  return definition ? providerRegistry.getConfiguredModel(definition, env) : '';
}

function getEffectiveModel(env: EnvLike = process.env) {
  return getConfiguredModel(env) || getDefaultModel(env.AI_PROVIDER);
}

function buildCatalog(currentConfig: EnvLike = {}) {
  const selectedProvider = normalizeProvider(currentConfig.AI_PROVIDER);
  const effectiveModel = getEffectiveModel(currentConfig);

  return {
    recommendedProvider: 'openrouter',
    recommendedModel: DEFAULT_MODELS.openrouter,
    providers: getProviderList().map((provider: { id: ProviderId }) => ({
      ...provider,
      selected: provider.id === selectedProvider,
      defaultModel: getDefaultModel(provider.id)
    })),
    openrouterPresets: getOpenRouterPresets(),
    selectedProvider,
    effectiveModel,
    selectedPreset: getPresetBySlug(effectiveModel)
  };
}

const OPENCODE_BASE_URL: string = providerRegistry.OPENCODE_BASE_URL;

export = {
  OPENCODE_BASE_URL,
  buildCatalog,
  getConfiguredModel,
  getDefaultModel,
  getEffectiveModel,
  normalizeOpenAIModel,
  getOpenRouterPresets,
  getPresetBySlug,
  getProviderList,
  normalizeProvider
};
