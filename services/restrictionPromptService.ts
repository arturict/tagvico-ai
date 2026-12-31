/**
 * Service for handling placeholder replacement in prompts
 * Used by all LLM services to ensure consistent placeholder handling
 */
class RestrictionPromptService {
  /**
   * Process placeholders in a prompt by replacing them with actual data
   * @param {string} prompt - The original prompt that may contain placeholders
   * @param {Array} existingTags - Array of existing tags
   * @param {Array|string} existingCorrespondentList - List of existing correspondents
   * @returns {string} - Prompt with placeholders replaced
   */
  static processRestrictionsInPrompt(
    prompt: string,
    existingTags: Array<string | { name?: string }>,
    existingCorrespondentList: string | Array<string | { name?: string }>
  ): string {
    // Replace placeholders in the original prompt
    const processed = this.replacePlaceholders(prompt, existingTags, existingCorrespondentList);
    const contract = require('./tagGroupService').promptContract();
    return contract ? `${processed}\n\n${contract}` : processed;
  }

  /**
   * Replace placeholders in the prompt with actual data
   * @param {string} prompt - The original prompt
   * @param {Array} existingTags - Array of existing tags
   * @param {Array|string} existingCorrespondentList - List of existing correspondents
   * @returns {string} - Prompt with placeholders replaced
   */
  static replacePlaceholders(
    prompt: string,
    existingTags: Array<string | { name?: string }>,
    existingCorrespondentList: string | Array<string | { name?: string }>
  ): string {
    let processedPrompt = prompt;

    // Replace %RESTRICTED_TAGS% placeholder
    if (processedPrompt.includes('%RESTRICTED_TAGS%')) {
      const tagsList = this._formatTagsList(existingTags);
      processedPrompt = processedPrompt.replace(/%RESTRICTED_TAGS%/g, () => tagsList);
    }

    // Replace %RESTRICTED_CORRESPONDENTS% placeholder
    if (processedPrompt.includes('%RESTRICTED_CORRESPONDENTS%')) {
      const correspondentsList = this._formatCorrespondentsList(existingCorrespondentList);
      processedPrompt = processedPrompt.replace(/%RESTRICTED_CORRESPONDENTS%/g, () => correspondentsList);
    }

    return processedPrompt;
  }

  /**
   * Format tags list into a comma-separated string
   * @param {Array} existingTags - Array of existing tags
   * @returns {string} - Comma-separated list of tag names or empty string
   */
  static _formatTagsList(existingTags: Array<string | { name?: string }>): string {
    if (!Array.isArray(existingTags) || existingTags.length === 0) {
      return '';
    }

    return existingTags
      .map(tag => typeof tag === 'string' ? tag : tag?.name)
      .filter(Boolean)
      .join(', ');
  }

  /**
   * Format correspondents list into a comma-separated string
   * @param {Array|string} existingCorrespondentList - List of existing correspondents
   * @returns {string} - Comma-separated list of correspondent names or empty string
   */
  static _formatCorrespondentsList(
    existingCorrespondentList: string | Array<string | { name?: string }>
  ): string {
    if (!existingCorrespondentList) {
      return '';
    }

    if (typeof existingCorrespondentList === 'string') {
      return existingCorrespondentList.trim();
    }

    if (Array.isArray(existingCorrespondentList)) {
      return existingCorrespondentList
        .filter(Boolean)  // Remove any null/undefined entries
        .map(correspondent => {
          if (typeof correspondent === 'string') return correspondent;
          return correspondent?.name || '';
        })
        .filter(name => name.length > 0)  // Remove empty strings
        .join(', ');
    }

    return '';
  }
}

module.exports = RestrictionPromptService;
