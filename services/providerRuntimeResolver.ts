// Loads the provider in use only. The others bring large SDKs that would cost
// memory and start-up time without ever being called.

interface RuntimeService { reset?: () => void }

const loaders: Record<string, () => RuntimeService> = {
  'ai-sdk-openai': () => require('./openaiService'),
  'ai-sdk-compatible': () => require('./customService'),
  'chatgpt-plan': () => require('./chatgptPlanService').default,
  'codex-runtime': () => require('./codexService'),
  'copilot-sdk': () => require('./copilotService'),
  'native-ollama': () => require('./ollamaService'),
  'typesafe-systemone': () => require('./typesafeService')
};
const loaded = new Map<string, RuntimeService>();

function getRuntimeService(runtimeAdapter?: string): RuntimeService {
  const adapter = runtimeAdapter && loaders[runtimeAdapter] ? runtimeAdapter : 'ai-sdk-compatible';
  const service = loaded.get(adapter) || loaders[adapter]();
  loaded.set(adapter, service);
  return service;
}

/** Clients keep the key and address they were created with. Drop them after a settings change. */
function resetRuntimeServices(): void {
  for (const service of loaded.values()) service.reset?.();
}

export = { getRuntimeService, resetRuntimeServices };
