const axios = require('axios');
const config = require('../config/config');
const RestrictionPromptService = require('./restrictionPromptService');
const tagGroupService = require('./tagGroupService');
const promptPolicyService = require('./promptPolicyService');
const { answerContract, existingNames, knownCustomFields } = require('./filingPrompt');
const { normalizeProvider } = require('./providerCatalogService');
const { filingAnswer } = require('./filingAnswer');
const { modelPost } = require('./modelGate');
const { analysisFailure, providerError, UNREADABLE_ANSWER } = require('./providerFailure');
const { PublicError, errorText: errorMessage } = require('./safeError');
const confidenceGuard = require('./confidenceGuard');
type ArchiveNames = import('./filingPrompt').ArchiveNames;
type AnalysisOptions = { externalApiData?: unknown };
type JsonSchema = Record<string, unknown>;
type OllamaResponseData = {
    response?: string | { tags?: unknown; correspondent?: unknown; title?: unknown; document_date?: unknown; document_type?: unknown; language?: unknown; custom_fields?: unknown; confidence?: unknown };
    prompt_eval_count?: number;
    eval_count?: number;
};
// Room for the answer: the filing JSON with custom fields.
const RESPONSE_TOKENS = 1024;
const MINIMUM_CONTEXT = 4096;
const CONTEXT_STEP = 8192;
// Ollama unloads an idle model after five minutes by default.
const MODEL_LOADED_MS = 5 * 60 * 1000;

/**
 * Service for document analysis using Ollama
 */
class OllamaService {
    apiUrl: string;
    model: string;
    apiKey: string;
    client: ReturnType<typeof axios.create>;
    documentAnalysisSchema: JsonSchema;
    loadedContext = { size: 0, usedAt: 0 };
    /**
     * Initialize the Ollama service
     */
    constructor() {
        this.apiUrl = '';
        this.model = '';
        this.apiKey = '';
        this.client = null;
        this.reset();

        // JSON schema for document analysis output
        this.documentAnalysisSchema = {
            type: "object",
            properties: {
                title: { type: "string" },
                correspondent: { type: "string" },
                tags: {
                    type: "array",
                    items: { type: "string" }
                },
                document_type: { type: "string" },
                document_date: { type: "string" },
                language: { type: "string" },
                custom_fields: {
                    type: "object",
                    additionalProperties: true
                },
                confidence: confidenceGuard.CONFIDENCE_SCHEMA
            },
            required: ["title", "correspondent", "tags", "document_type", "document_date", "language", "confidence"]
        };
    }

    reset() {
        const provider = normalizeProvider(config.aiProvider);
        const runtimeConfig = provider === 'ollama-cloud' ? config.ollamaCloud : config.ollama;
        this.apiUrl = runtimeConfig.apiUrl.replace(/\/+$/, '');
        this.model = runtimeConfig.model;
        this.apiKey = runtimeConfig.apiKey || '';
        this.loadedContext = { size: 0, usedAt: 0 };
        this.client = axios.create({
            timeout: 1800000,
            headers: this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : undefined
        });
    }

    refreshConfig() {
        const provider = normalizeProvider(config.aiProvider);
        const runtimeConfig = provider === 'ollama-cloud' ? config.ollamaCloud : config.ollama;
        if (this.apiUrl !== runtimeConfig.apiUrl.replace(/\/+$/, '') || this.model !== runtimeConfig.model || this.apiKey !== (runtimeConfig.apiKey || '')) {
            this.reset();
        }
    }

    /**
     * Analyze a document and extract metadata
     * @param {string} content - Document content
     * @param {Array} existingTags - List of existing tags
     * @param {Array} existingCorrespondentList - List of existing correspondents
     * @param {string} id - Document ID
     * @param {string} customPrompt - Custom prompt (optional)
     * @returns {Object} Analysis results
     */
    async analyzeDocument(content: string, existingTags: string[] = [], existingCorrespondentList: string[] = [], existingDocumentTypesList: string[] = [], id: string, customPrompt: string | null = null, options: AnalysisOptions = {}) {
        try {
            this.refreshConfig();
            // Truncate content if needed
            content = this._truncateContent(content);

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

            const names = { tags: existingTags, correspondents: existingCorrespondentList, documentTypes: existingDocumentTypesList };
            const prompt = await this._buildPrompt(content, names, validatedExternalApiData, customPrompt);
            const systemPrompt = confidenceGuard.appendConfidencePrompt(
                RestrictionPromptService.replacePlaceholders(this._generateSystemPrompt(), names.tags, names.correspondents)
            );

            const numCtx = this._calculateNumCtx(this._calculatePromptTokenCount(prompt + systemPrompt), RESPONSE_TOKENS);

            console.log(`[DEBUG] Use existing data: ${config.useExistingData}, Restrictions applied based on useExistingData setting`);
            console.log(`[DEBUG] External API data: ${validatedExternalApiData ? 'included' : 'none'}`);

            // Call Ollama API
            const response = await this._callOllamaAPI(prompt, systemPrompt, numCtx, this._answerSchema(customPrompt));

            // Process response
            const parsedResponse = this._processOllamaResponse(response);

            // Check for missing data
            if (!(parsedResponse.tags as unknown[]).length && !parsedResponse.correspondent) {
                console.warn('No tags or correspondent found in response from Ollama for Document. Please review your prompt or switch to OpenAI for better results.');
            }

            // Return results in consistent format
            return {
                document: parsedResponse,
                metrics: this._metricsFromOllamaResponse(response),
                truncated: false
            };
        } catch (error) {
            return analysisFailure(error);
        }
    }

    /**
     * Truncate content to maximum length if specified
     * @param {string} content - Content to truncate
     * @returns {string} Truncated content
     */
    _truncateContent(content: string) {
        try {
            if (process.env.CONTENT_MAX_LENGTH) {
                console.log('Truncating content to max length:', process.env.CONTENT_MAX_LENGTH);
                return content.substring(0, Number(process.env.CONTENT_MAX_LENGTH));
            }
        } catch (error) {
            console.error('Error truncating content:', errorMessage(error));
        }
        return content;
    }

    /**
     * The schema for one document. Ollama writes the fields in the order of the
     * schema. A small model that has just written "de" also writes the title and
     * the tags in German; otherwise it often continues in the English of the
     * prompt. Someone's own instructions may ask for another language, and a
     * model that wrote "de" first ignores that, so they keep the old order.
     */
    _answerSchema(customPrompt: string | null = null): JsonSchema {
        if (promptPolicyService.hasOwnInstructions(customPrompt)) return this.documentAnalysisSchema;
        const { language, ...others } = this.documentAnalysisSchema.properties as JsonSchema;
        return { ...this.documentAnalysisSchema, properties: { language, ...others } };
    }

    /** What the model has to know about the archive, followed by the document. */
    async _buildPrompt(content: string, names: ArchiveNames, externalApiData: string | null = null, customPrompt: string | null = null) {
        const contract = tagGroupService.promptContract();
        const parts = config.usePromptTags === 'yes'
            ? [`Take these tags and try to match one or more to the document content.\n\n${config.specialPromptPreDefinedTags}`]
            : [
                existingNames(names),
                (await knownCustomFields()).prompt,
                answerContract(),
                externalApiData && `Additional context from external API:\n${externalApiData}`
            ];
        return [customPrompt, ...parts, contract, JSON.stringify(content)].filter(Boolean).join('\n\n');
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

        // Calculate tokens for the data (using simple estimation for Ollama)
        const dataTokens = Math.ceil(dataString.length / 4);

        if (dataTokens > maxTokens) {
            console.warn(`[WARNING] External API data (${dataTokens} tokens) exceeds limit (${maxTokens}), truncating`);
            // Simple truncation based on character count
            const maxChars = maxTokens * 4;
            return dataString.substring(0, maxChars);
        }

        console.log(`[DEBUG] External API data validated: ${dataTokens} tokens`);
        return dataString;
    }

    /**
     * Generate system prompt for document analysis
     * @returns {string} System prompt
     */
    _generateSystemPrompt() {
        return `${promptPolicyService.configuredPrompt()}

            YOU MUSTNOT: Ask for additional information or clarification, or ask questions about the document, or ask for additional context.
            YOU MUSTNOT: Return a response without the desired JSON format.
            YOU MUST: Use exactly this format.
            ${answerContract()}
            ALWAYS USE THE INFORMATION TO FILL OUT THE JSON OBJECT. DO NOT ASK BACK QUESTIONS.
            ${tagGroupService.promptContract()}
        `;
    }

    /**
     * Estimate the tokens of a prompt. English averages about four characters
     * per token, German and OCR text about three. Too small an estimate makes
     * Ollama cut the start of the prompt without telling.
     */
    _calculatePromptTokenCount(prompt: string) {
        return Math.ceil(prompt.length / 3);
    }

    /**
     * Context window for a request. Ollama loads the model again whenever this
     * number changes, which an exact number per document would cause for almost
     * every document. So it grows in steps, and a larger window that is still
     * loaded is used again for a smaller document.
     */
    _calculateNumCtx(promptTokenCount: number, expectedResponseTokens: number) {
        const needed = promptTokenCount + expectedResponseTokens;
        const limit = Number(config.tokenLimit) || Infinity;
        const step = needed <= MINIMUM_CONTEXT ? MINIMUM_CONTEXT : Math.ceil(needed / CONTEXT_STEP) * CONTEXT_STEP;
        const loaded = Date.now() - this.loadedContext.usedAt < MODEL_LOADED_MS ? this.loadedContext.size : 0;
        const size = Math.min(Math.max(step, loaded), limit);
        this.loadedContext = { size, usedAt: Date.now() };
        return size;
    }

    /**
     * Call Ollama API
     * @param {string} prompt - Prompt text
     * @param {string} systemPrompt - System prompt
     * @param {number} numCtx - Context window size
     * @param {Object} schema - Response schema
     * @returns {Object} Ollama API response
     */
    async _callOllamaAPI(prompt: string, systemPrompt: string, numCtx: number, schema: JsonSchema) {
        this.refreshConfig();
        const response = await modelPost(`${this.apiUrl}/api/generate`, {
            model: this.model,
            prompt: prompt,
            system: systemPrompt,
            stream: false,
            // Reasoning models such as Qwen 3.5 and Ornith otherwise place the
            // schema result in Ollama's `thinking` field and leave `response`
            // empty. Document analysis needs the JSON in `response`.
            think: false,
            format: schema,
            options: {
                temperature: 0.7,
                top_p: 0.9,
                repeat_penalty: 1.1,
                top_k: 7,
                num_predict: RESPONSE_TOKENS,
                num_ctx: numCtx
            }
        }, {}, this.client);

        if (!response.data) {
            throw new PublicError('Invalid response from Ollama API');
        }

        return response.data;
    }

    /**
     * Process Ollama API response
     * @param {Object} responseData - Ollama API response data
     * @returns {Object} Parsed response
     */
    _processOllamaResponse(responseData: OllamaResponseData) {
        const { response } = responseData;
        if (!response) throw new PublicError('No response data from Ollama API');
        return filingAnswer(typeof response === 'object' ? response : this._parseResponse(response));
    }

    _metricsFromOllamaResponse(responseData: OllamaResponseData) {
        const promptTokens = Number.isFinite(responseData.prompt_eval_count) ? Number(responseData.prompt_eval_count) : 0;
        const completionTokens = Number.isFinite(responseData.eval_count) ? Number(responseData.eval_count) : 0;
        return {
            promptTokens,
            completionTokens,
            totalTokens: promptTokens + completionTokens
        };
    }

    /**
     * Parse text response to extract JSON
     * @param {string} response - Response text
     * @returns {Object} Parsed object
     */
    _parseResponse(response: string) {
        const json = response.match(/\{[\s\S]*\}/)?.[0];
        // The parser's own message quotes the answer, so it is not passed on.
        for (const candidate of json ? [json, this._sanitizeJsonString(json)] : []) {
            try {
                return JSON.parse(candidate) as Record<string, unknown>;
            } catch { /* try the repaired text */ }
        }
        throw new PublicError(UNREADABLE_ANSWER);
    }

    /**
     * Sanitize a JSON string
     * @param {string} jsonStr - JSON string to sanitize
     * @returns {string} Sanitized JSON string
     */
    _sanitizeJsonString(jsonStr: string) {
        return jsonStr
            .replace(/,\s*}/g, '}') // Remove trailing commas before closing braces
            .replace(/,\s*]/g, ']') // Remove trailing commas before closing brackets
            .replace(/(['"])?([a-zA-Z0-9_]+)(['"])?\s*:/g, '"$2":'); // Ensure property names are quoted
    }

    /**
     * Generate text based on a prompt
     * @param {string} prompt - The prompt to generate text from
     * @returns {Promise<string>} - The generated text
     */
    async generateText(prompt: string) {
        try {
            this.refreshConfig();
            // Calculate context window size based on prompt length
            const promptTokenCount = this._calculatePromptTokenCount(prompt);
            const numCtx = this._calculateNumCtx(promptTokenCount, 512);

            // Simple system prompt for text generation
            const systemPrompt = `You are a helpful assistant. Generate a clear, concise, and informative response to the user's question or request.`;

            // Call Ollama API without enforcing a specific response format
            const response = await modelPost(`${this.apiUrl}/api/generate`, {
                model: this.model,
                prompt: prompt,
                system: systemPrompt,
                stream: false,
                options: {
                    temperature: 0.7,
                    top_p: 0.9,
                    num_predict: 1024,
                    num_ctx: numCtx
                }
            }, {}, this.client);

            if (!response.data || !response.data.response) {
                throw new PublicError('Invalid response from Ollama API');
            }

            return response.data.response;
        } catch (error) {
            throw providerError(error);
        }
    }

    /**
     * Check if the Ollama service is running
     * @returns {Promise<boolean>} - True if the service is running, false otherwise
     */
    async checkStatus() {
        // use ollama status endpoint
        try {
            this.refreshConfig();
            const response = await this.client.get(`${this.apiUrl}/api/ps`);
            if (response.status === 200) {
                const data = response.data;
                // Ensure data is an array and has at least one model
                let modelName = null;
                if (Array.isArray(data.models) && data.models.length > 0) {
                    modelName = data.models[0].name;
                }
                console.log('Ollama model name:', modelName);
                return { status: 'ok', model: modelName };
            }
        } catch (error) {
            console.error('Error checking Ollama service status:', providerError(error).message);
        }
        return { status: 'error' };
    }
}

module.exports = new OllamaService();
