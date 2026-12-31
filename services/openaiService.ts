const {
  calculateTokens,
  calculateTotalPromptTokens,
  truncateToTokenLimit
} = require('./serviceUtils');
const OpenAI = require('openai');
const config = require('../config/config');
const { normalizeProvider } = require('./providerCatalogService');
const { loadThumbnail, buildUserMessage } = require('./thumbnailHelper');
const confidenceGuard = require('./confidenceGuard');
const { analysisFailure, parseModelAnswer, providerError, UNREADABLE_ANSWER } = require('./providerFailure');
const { PublicError, errorText: errorMessage } = require('./safeError');
const { filingPrompt } = require('./filingPrompt');
const openaiBatchService = require('./openaiBatchService');
const { ProviderAdapter } = require('./providerAdapter');
const { isOpenAIReasoningModel, openAIReasoningEffort } = require('./openaiModelParameters');
type AnalysisOptions = { externalApiData?: unknown };

class OpenAIService extends ProviderAdapter {
  constructor() {
    super();
    this.name = 'openai';
    this.displayName = 'OpenAI compatible';
    this.privacy = 'cloud';
    this.costTier = 'paid';
    this.client = null;
    this.clientKey = null;
  }

  async healthcheck() {
    const started = Date.now();
    try {
      this.initialize();
      if (!this.client) throw new PublicError('Provider credentials are not configured');
      await this.client.models.list();
      return { ok: true, latencyMs: Date.now() - started };
    } catch (error) { return { ok: false, error: errorMessage(error), latencyMs: Date.now() - started }; }
  }

  modelMetadata() {
    return { id: config.aiModel || '', contextWindow: Number(config.tokenLimit || 0), supportsImages: true };
  }

  /** The model of the provider this service is running for. */
  configuredModel(): string {
    return normalizeProvider(config.aiProvider) === 'openrouter' ? config.openrouter.model : config.openai.model;
  }

  reset() {
    this.client = null;
    this.clientKey = null;
  }

  initialize() {
    const provider = normalizeProvider(config.aiProvider);

    if (provider === 'ollama' && (!this.client || this.clientKey !== `${provider}:${config.ollama.apiUrl}`)) {
      this.client = new OpenAI({
        baseURL: config.ollama.apiUrl + '/v1',
        apiKey: 'ollama'
      });
      this.clientKey = `${provider}:${config.ollama.apiUrl}`;
    } else if (provider === 'compatible' && (!this.client || this.clientKey !== `${provider}:${config.compatible.apiUrl}`)) {
      this.client = new OpenAI({
        baseURL: config.compatible.apiUrl,
        apiKey: config.compatible.apiKey || 'Tagvico AI-compatible'
      });
      this.clientKey = `${provider}:${config.compatible.apiUrl}`;
    } else if (provider === 'openrouter' && (!this.client || this.clientKey !== `${provider}:${config.openrouter.baseUrl}`)) {
      if (config.openrouter.apiKey) {
        this.client = new OpenAI({
          apiKey: config.openrouter.apiKey,
          baseURL: config.openrouter.baseUrl,
          defaultHeaders: {
            'HTTP-Referer': process.env.OPENROUTER_HTTP_REFERER || 'https://github.com/arturict/tagvico-ai',
            'X-Title': 'Tagvico AI'
          }
        });
        this.clientKey = `${provider}:${config.openrouter.baseUrl}`;
      }
    } else if (provider === 'openai' && (!this.client || this.clientKey !== provider)) {
      if (config.openai.apiKey) {
        this.client = new OpenAI({
          apiKey: config.openai.apiKey
        });
        this.clientKey = provider;
      }
    }
  }

  async analyzeDocument(content: string, existingTags: string[] = [], existingCorrespondentList: string[] = [], existingDocumentTypesList: string[] = [], id: string, customPrompt: string | null = null, options: AnalysisOptions = {}) {
    try {
      this.initialize();
      const now = new Date();
      const timestamp = now.toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' });

      if (!this.client) {
        throw new PublicError('OpenAI client not initialized');
      }

      // Handle thumbnail caching
      const { thumbnailAvailable, thumbnailData } = await loadThumbnail(id);

      // Get external API data if available and validate it
      const externalApiData = options.externalApiData ?? null;
      let validatedExternalApiData = null;

      if (externalApiData !== null && externalApiData !== undefined) {
        try {
          validatedExternalApiData = await this._validateAndTruncateExternalApiData(externalApiData);
          console.log('[DEBUG] External API data validated and included');
        } catch (error) {
          console.warn('[WARNING] External API data validation failed:', errorMessage(error));
          validatedExternalApiData = null;
        }
      }

      const provider = normalizeProvider(config.aiProvider);
      const model = this.configuredModel();
      const { system: systemPrompt } = await filingPrompt(
        { tags: existingTags, correspondents: existingCorrespondentList, documentTypes: existingDocumentTypesList },
        { customPrompt, externalData: validatedExternalApiData }
      );

      const totalPromptTokens = calculateTotalPromptTokens(systemPrompt);

      const maxTokens = Number(config.tokenLimit);
      const reservedTokens = totalPromptTokens + Number(config.responseTokens);
      const availableTokens = maxTokens - reservedTokens;

      // Validate that we have positive available tokens
      if (availableTokens <= 0) {
        console.warn(`[WARNING] No available tokens for content. Reserved: ${reservedTokens}, Max: ${maxTokens}`);
        throw new PublicError('Token limit exceeded: prompt too large for available token limit');
      }

      console.log(`[DEBUG] Token calculation - Prompt: ${totalPromptTokens}, Reserved: ${reservedTokens}, Available: ${availableTokens}`);
      console.log(`[DEBUG] Use existing data: ${config.useExistingData}, Restrictions applied based on useExistingData setting`);
      console.log(`[DEBUG] External API data: ${validatedExternalApiData ? 'included' : 'none'}`);

      const truncatedContent = truncateToTokenLimit(content, availableTokens);


      const userMessage = {
        role: 'user',
        content: buildUserMessage(truncatedContent, thumbnailAvailable ? thumbnailData : null)
      };

      const responsePayload: Record<string, unknown> = {
        model,
        messages: [
          {
            role: 'system',
            content: systemPrompt
          },
          userMessage
        ]
      };

      if (!isOpenAIReasoningModel(model)) {
        responsePayload.temperature = 0.3;
      }

      const reasoningEffort = openAIReasoningEffort(model, process.env.AI_REASONING_EFFORT);
      if (reasoningEffort) {
        responsePayload.reasoning_effort = reasoningEffort;
      }

      if (provider === 'openai' && config.processingMode === 'flex') {
        responsePayload.service_tier = 'flex';
      }

      const response = provider === 'openai' && config.processingMode === 'batch'
        ? await openaiBatchService.enqueue(this.client, responsePayload)
        : await this.client.chat.completions.create(
          responsePayload,
          config.processingMode === 'flex' ? { timeout: 15 * 60 * 1000 } : undefined
        );

      if (!response?.choices?.[0]?.message?.content) {
        throw new PublicError('Invalid API response structure');
      }

      console.log(`[DEBUG] [${timestamp}] OpenAI request sent`);
      console.log(`[DEBUG] [${timestamp}] Total tokens: ${response.usage.total_tokens}`);

      const usage = response.usage;
      const mappedUsage = {
        promptTokens: usage.prompt_tokens,
        completionTokens: usage.completion_tokens,
        totalTokens: usage.total_tokens
      };

      let parsedResponse = parseModelAnswer(response.choices[0].message.content);
      if (!Array.isArray(parsedResponse.tags) || typeof parsedResponse.correspondent !== 'string') {
        throw new PublicError(UNREADABLE_ANSWER);
      }

      // Annotate the response with the held_for_review fields based on
      // per-field confidence. Field values are never logged.
      parsedResponse = confidenceGuard.annotateHeldFields(parsedResponse);

      return {
        document: parsedResponse,
        metrics: mappedUsage,
        truncated: truncatedContent.length < content.length
      };
    } catch (error) {
      return analysisFailure(error);
    }
  }

  /**
   * Validate and truncate external API data to prevent token overflow
   * @param {any} apiData - The external API data to validate
   * @param {number} maxTokens - Maximum tokens allowed for external data (default: 500)
   * @returns {string} - Validated and potentially truncated data string
   */
  async _validateAndTruncateExternalApiData(apiData: unknown, maxTokens = 500) {
    if (apiData === null || apiData === undefined) {
      return null;
    }

    const dataString = typeof apiData === 'object'
      ? JSON.stringify(apiData, null, 2)
      : String(apiData);

    // Calculate tokens for the data
    const dataTokens = calculateTokens(dataString);

    if (dataTokens > maxTokens) {
      console.warn(`[WARNING] External API data (${dataTokens} tokens) exceeds limit (${maxTokens}), truncating`);
      return truncateToTokenLimit(dataString, maxTokens);
    }

    console.log(`[DEBUG] External API data validated: ${dataTokens} tokens`);
    return dataString;
  }

  /**
   * Generate text based on a prompt
   * @param {string} prompt - The prompt to generate text from
   * @returns {Promise<string>} - The generated text
   */
  async generateText(prompt: string) {
    try {
      this.initialize();

      if (!this.client) {
        throw new PublicError('OpenAI client not initialized - missing API key');
      }

      const model = this.configuredModel();

      const response = await this.client.chat.completions.create({
        model: model,
        messages: [
          {
            role: "user",
            content: prompt
          }
        ],
        ...(isOpenAIReasoningModel(model) ? {} : { temperature: 0.7 })
      });

      if (!response?.choices?.[0]?.message?.content) {
        throw new PublicError('Invalid API response structure');
      }

      return response.choices[0].message.content;
    } catch (error) {
      throw providerError(error);
    }
  }

  async checkStatus() {
    // send test request to OpenAI API and respond with 'ok' or 'error'
    try {
      this.initialize();

      if (!this.client) {
        throw new PublicError('OpenAI client not initialized - missing API key');
      }
      const model = this.configuredModel();
      const response = await this.client.chat.completions.create({
        model,
        messages: [
          {
            role: "user",
            content: "Test"
          }
        ],
        ...(isOpenAIReasoningModel(model) ? {} : { temperature: 0.7 })
      });
      if (!response?.choices?.[0]?.message?.content) {
        throw new PublicError('Invalid API response structure');
      }
      return { status: 'ok', model };
    } catch (error) {
      const { message } = providerError(error);
      console.error('The AI provider did not answer the status check:', message);
      return { status: 'error', error: message };
    }
  }
}

module.exports = new OpenAIService();
