/** The recommended default for filing; shown as such wherever a provider offers it. */
export const isRecommendedModel = (modelId: string) => /(^|\/)gpt-6-luna$/i.test(modelId);
