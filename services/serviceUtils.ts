// services/serviceUtils.ts
//
// Token counting for the TOKEN_LIMIT guard. The limit is a budget the user
// sets, far below what the models accept, so an estimate is enough and the
// same rule works for every provider.

const CHARACTERS_PER_TOKEN = 4;
const TOKENS_PER_MESSAGE = 4;

function calculateTokens(text: string): number {
  return Math.ceil(text.length / CHARACTERS_PER_TOKEN);
}

/** Tokens of a system prompt and the prompts sent with it. */
function calculateTotalPromptTokens(systemPrompt: string, additionalPrompts: (string | null | undefined)[] = []): number {
  const prompts = [systemPrompt, ...additionalPrompts.filter((prompt): prompt is string => Boolean(prompt))];
  return prompts.reduce((total, prompt) => total + calculateTokens(prompt) + TOKENS_PER_MESSAGE, 0);
}

/** Shortens a text to a token budget, at a space if one is close to the end. */
function truncateToTokenLimit(text: string, maxTokens: number): string {
  if (calculateTokens(text) <= maxTokens) return text;
  const cut = text.slice(0, Math.max(0, maxTokens) * CHARACTERS_PER_TOKEN)
    // Do not leave half of a character that takes two code units.
    .replace(/[\uD800-\uDBFF]$/, '');
  const lastSpace = cut.lastIndexOf(' ');
  return lastSpace > cut.length * 0.8 ? cut.slice(0, lastSpace) : cut;
}

module.exports = {
  calculateTokens,
  calculateTotalPromptTokens,
  truncateToTokenLimit
};
