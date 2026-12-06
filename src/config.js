// Turns environment variables into one validated config object.
// Every setting is documented in .env.example.

import path from 'node:path';
import { assertTimeZone } from './time.js';

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function isLoopbackHost(host) {
  const h = String(host || '').toLowerCase();
  return LOOPBACK.has(h) || /^127\.\d+\.\d+\.\d+$/.test(h);
}

export function loadConfig(env, { rootDir, demo = false, live = false, portOverride = null } = {}) {
  const str = (key, fallback = '') => {
    const v = env[key];
    return v === undefined || v === null || String(v).trim() === '' ? fallback : String(v).trim();
  };
  const bool = (key, fallback) => {
    const v = str(key).toLowerCase();
    if (!v) return fallback;
    if (['1', 'true', 'yes', 'on'].includes(v)) return true;
    if (['0', 'false', 'no', 'off'].includes(v)) return false;
    throw new ConfigError(`${key} must be true or false, not "${v}".`);
  };
  const int = (key, fallback, min, max) => {
    const v = str(key);
    if (!v) return fallback;
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) throw new ConfigError(`${key} must be a whole number from ${min} to ${max}, not "${v}".`);
    return n;
  };
  const list = (key) =>
    str(key)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  const resolvePath = (p) => (path.isAbsolute(p) ? p : path.resolve(rootDir, p));

  const host = str('VRC_HOST', '127.0.0.1');
  const port = portOverride !== null ? portOverride : demo ? int('VRC_DEMO_PORT', 8792, 0, 65535) : int('VRC_PORT', 8791, 0, 65535);
  const dataDir = resolvePath(str('VRC_DATA_DIR', 'data'));
  const dbPath = demo ? resolvePath(str('VRC_DEMO_DB_PATH', path.join(dataDir, 'demo.db'))) : resolvePath(str('VRC_DB_PATH', path.join(dataDir, 'recall.db')));

  const timezone = str('VRC_TIMEZONE', 'Asia/Kolkata');
  try {
    assertTimeZone(timezone);
  } catch (err) {
    throw new ConfigError(`VRC_TIMEZONE: ${err.message}`);
  }

  const authToken = str('VRC_AUTH_TOKEN');
  if (authToken && authToken.length < 16) throw new ConfigError('VRC_AUTH_TOKEN must be at least 16 characters long.');
  if (!isLoopbackHost(host) && !authToken) {
    throw new ConfigError(
      `VRC_HOST is "${host}", which other devices can reach, so VRC_AUTH_TOKEN is required. ` +
        'Set a long random VRC_AUTH_TOKEN in .env, or set VRC_HOST=127.0.0.1.',
    );
  }

  let publicBaseUrl = str('VRC_PUBLIC_BASE_URL').replace(/\/+$/, '');
  let publicBaseUrlProblem = null;
  if (publicBaseUrl) {
    let parsed;
    try {
      parsed = new URL(publicBaseUrl);
    } catch {
      throw new ConfigError(`VRC_PUBLIC_BASE_URL is not a valid URL: "${publicBaseUrl}".`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new ConfigError('VRC_PUBLIC_BASE_URL must start with http:// or https://.');
    publicBaseUrl = `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
    if (isLoopbackHost(parsed.hostname) || parsed.hostname === '0.0.0.0') {
      publicBaseUrlProblem = 'VRC_PUBLIC_BASE_URL points at this computer only (localhost), so a phone cannot open it.';
    }
  } else {
    publicBaseUrlProblem = 'VRC_PUBLIC_BASE_URL is not set.';
  }

  let extraBody = {};
  const extraBodyRaw = str('LITELLM_EXTRA_BODY');
  if (extraBodyRaw) {
    try {
      extraBody = JSON.parse(extraBodyRaw);
    } catch {
      throw new ConfigError('LITELLM_EXTRA_BODY must be valid JSON, for example {"reasoning_effort":"low"}.');
    }
    if (!extraBody || typeof extraBody !== 'object' || Array.isArray(extraBody)) throw new ConfigError('LITELLM_EXTRA_BODY must be a JSON object.');
  }

  let llmMode = str('VRC_LLM_MODE', 'litellm').toLowerCase();
  if (demo && !live) llmMode = 'demo';
  if (!['litellm', 'demo', 'off'].includes(llmMode)) throw new ConfigError('VRC_LLM_MODE must be litellm, demo or off.');
  const questionLanguage = str('VRC_QUESTION_LANGUAGE', 'match').toLowerCase();
  if (!['match', 'english'].includes(questionLanguage)) throw new ConfigError('VRC_QUESTION_LANGUAGE must be match or english.');

  return {
    rootDir,
    demo,
    host,
    port,
    dataDir,
    dbPath,
    logDir: resolvePath(str('VRC_LOG_DIR', 'logs')),
    backupDir: resolvePath(str('VRC_BACKUP_DIR', 'backups')),
    timezone,
    sessionSize: int('VRC_SESSION_SIZE', 3, 1, 10),
    authToken,
    allowedHosts: list('VRC_ALLOWED_HOSTS').map((h) => h.toLowerCase()),
    publicBaseUrl,
    publicBaseUrlProblem,
    notificationsEnabled: bool('VRC_NOTIFICATIONS_ENABLED', false),
    telegramAllowedChatIds: list('VRC_TELEGRAM_ALLOWED_CHAT_IDS'),
    fetchTitles: demo ? false : bool('VRC_FETCH_TITLES', true),
    devTools: demo,
    llm: {
      mode: llmMode,
      baseUrl: str('LITELLM_BASE_URL', 'http://127.0.0.1:4000/v1').replace(/\/+$/, ''),
      model: str('LITELLM_MODEL'),
      apiKey: str('LITELLM_API_KEY'),
      timeoutMs: int('LITELLM_TIMEOUT_MS', 90_000, 1000, 600_000),
      gradeTimeoutMs: int('LITELLM_GRADE_TIMEOUT_MS', 45_000, 1000, 600_000),
      maxTokens: int('LITELLM_MAX_TOKENS', 4000, 200, 64_000),
      extraBody,
      grading: bool('VRC_MODEL_GRADING', true),
      questionLanguage,
    },
  };
}

/** A safe-to-print summary: no token, no API key. */
export function describeConfig(config) {
  return {
    mode: config.demo ? 'demo' : 'normal',
    listen: `${config.host}:${config.port}`,
    db: config.dbPath,
    timezone: config.timezone,
    session_size: config.sessionSize,
    auth: config.authToken ? 'token required' : 'none (this computer only)',
    public_base_url: config.publicBaseUrl || '(not set)',
    notifications: config.notificationsEnabled ? 'enabled' : 'disabled',
    llm_mode: config.llm.mode,
    llm_base_url: config.llm.mode === 'litellm' ? config.llm.baseUrl : '',
    llm_model: config.llm.mode === 'litellm' ? config.llm.model || '(not set)' : '',
    llm_key: config.llm.mode === 'litellm' ? (config.llm.apiKey ? 'set' : 'not set') : '',
    model_grading: config.llm.grading ? 'on' : 'off',
  };
}
