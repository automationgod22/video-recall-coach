// LiteLLM (OpenAI-compatible) chat client. The key is only ever sent in the
// Authorization header and is never logged or put into an error message.

/** The provider could not be used right now: offline, wrong key, unknown model, rate limit. */
export class LlmUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = 'LlmUnavailableError';
  }
}

/** The provider answered, but not with something usable. */
export class LlmOutputError extends Error {
  constructor(message, raw = '') {
    super(message);
    this.name = 'LlmOutputError';
    this.raw = raw;
  }
}

function matchBalanced(text, start) {
  const open = text[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function pickObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  // Some models wrap the object in a one-element array.
  if (Array.isArray(value) && value.length > 0 && value[0] && typeof value[0] === 'object' && !Array.isArray(value[0])) return value[0];
  return null;
}

/**
 * Finds the JSON object in a model reply. Handles code fences, text before or after
 * the object, leaked <think> blocks, and an object wrapped in an array.
 */
export function extractJson(content) {
  const text = String(content === null || content === undefined ? '' : content)
    .replace(/<think>[\s\S]*?<\/think>/gi, ' ')
    .trim();
  const candidates = [text];
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fence) candidates.push(fence[1].trim());
  let scanned = 0;
  for (let i = 0; i < text.length && scanned < 25; i++) {
    if (text[i] === '{' || text[i] === '[') {
      scanned++;
      const end = matchBalanced(text, i);
      if (end > i) candidates.push(text.slice(i, end + 1));
    }
  }
  for (const candidate of candidates) {
    try {
      const object = pickObject(JSON.parse(candidate));
      if (object) return object;
    } catch {
      // Try the next candidate.
    }
  }
  throw new LlmOutputError('The model did not return a JSON object.', text.slice(0, 2000));
}

function readContent(message) {
  if (!message) return '';
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content)) {
    return message.content.map((part) => (typeof part === 'string' ? part : part && typeof part.text === 'string' ? part.text : '')).join('');
  }
  return '';
}

function shortProviderError(bodyText) {
  try {
    const parsed = JSON.parse(bodyText);
    const message = parsed && parsed.error ? (typeof parsed.error === 'string' ? parsed.error : parsed.error.message) : parsed && parsed.message;
    if (message) return String(message).replace(/\s+/g, ' ').slice(0, 240);
  } catch {
    // Not JSON.
  }
  return String(bodyText || '').replace(/\s+/g, ' ').slice(0, 240);
}

export function createLiteLlmClient(llmConfig, { fetchImpl = globalThis.fetch, redact = (s) => s } = {}) {
  const cfg = llmConfig;
  return {
    kind: 'litellm',
    label: () => `model:${cfg.model}`,
    isConfigured: () => Boolean(cfg.baseUrl && cfg.model),
    notConfiguredReason: () => (!cfg.model ? 'LiteLLM is not set up: LITELLM_MODEL is empty in .env.' : 'LiteLLM is not set up: LITELLM_BASE_URL is empty in .env.'),

    /**
     * Sends chat messages and returns { json, raw, model }.
     * Throws LlmUnavailableError or LlmOutputError with a message a person can act on.
     */
    async chatJson({ messages, maxTokens = cfg.maxTokens, timeoutMs = cfg.timeoutMs }) {
      if (!this.isConfigured()) throw new LlmUnavailableError(this.notConfiguredReason());
      const url = `${cfg.baseUrl}/chat/completions`;
      const headers = { 'content-type': 'application/json' };
      if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;
      const body = { model: cfg.model, messages, temperature: 0.2, max_tokens: maxTokens, ...cfg.extraBody };

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let status;
      let bodyText;
      try {
        const res = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(body), signal: controller.signal });
        status = res.status;
        bodyText = await res.text();
      } catch (err) {
        if (controller.signal.aborted) throw new LlmUnavailableError(`LiteLLM did not answer within ${Math.round(timeoutMs / 1000)} seconds.`);
        const code = (err && err.cause && err.cause.code) || (err && err.code) || (err && err.message) || 'network error';
        throw new LlmUnavailableError(`Cannot reach LiteLLM at ${cfg.baseUrl} (${redact(String(code))}). Is the proxy running?`);
      } finally {
        clearTimeout(timer);
      }

      if (status < 200 || status >= 300) {
        const detail = redact(shortProviderError(bodyText));
        if (status === 401 || status === 403) throw new LlmUnavailableError(`LiteLLM refused the request (HTTP ${status}). Check LITELLM_API_KEY in .env. ${detail}`);
        if (status === 404) throw new LlmUnavailableError(`LiteLLM does not know the model "${cfg.model}" (HTTP 404). Check LITELLM_MODEL in .env. ${detail}`);
        if (status === 429) throw new LlmUnavailableError(`LiteLLM is rate limited right now (HTTP 429). ${detail}`);
        throw new LlmUnavailableError(`LiteLLM returned HTTP ${status}. ${detail}`);
      }

      let data;
      try {
        data = JSON.parse(bodyText);
      } catch {
        throw new LlmUnavailableError('LiteLLM answered with something that is not JSON. Check LITELLM_BASE_URL (it should end in /v1).');
      }
      const choice = data && Array.isArray(data.choices) ? data.choices[0] : null;
      const content = readContent(choice && choice.message);
      if (!content.trim()) {
        if (choice && choice.finish_reason === 'length') {
          throw new LlmOutputError(
            'The model used its whole token budget before answering (finish_reason=length). ' +
              'Raise LITELLM_MAX_TOKENS, or lower the thinking effort with LITELLM_EXTRA_BODY.',
          );
        }
        throw new LlmOutputError('The model returned an empty answer.');
      }
      return { json: extractJson(content), raw: content, model: (data && data.model) || cfg.model };
    },
  };
}

/** Used when VRC_LLM_MODE=off: nothing is ever sent anywhere. */
export function createDisabledClient() {
  return {
    kind: 'off',
    label: () => 'off',
    isConfigured: () => false,
    notConfiguredReason: () => 'The language model is switched off (VRC_LLM_MODE=off).',
    async chatJson() {
      throw new LlmUnavailableError(this.notConfiguredReason());
    },
  };
}
