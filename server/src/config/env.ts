import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const ROOT_DIR = path.resolve(__dirname, '../../..');
dotenv.config({ path: path.join(ROOT_DIR, '.env') });

export const SUPPORTED_GEMINI_MODELS = [
  { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash (Fast)' },
  { id: 'gemini-2.5-flash-lite', label: 'Gemini 2.5 Flash-Lite (Ultra Fast)' },
  { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro (Deep Reasoning)' },
] as const;

export const SUPPORTED_GROQ_MODELS = [
  { id: 'openai/gpt-oss-20b', label: 'OpenAI GPT-OSS 20B (Fastest)' },
  { id: 'openai/gpt-oss-120b', label: 'OpenAI GPT-OSS 120B (Balanced)' },
  { id: 'llama-3.1-8b-instant', label: 'Llama 3.1 8B Instant' },
  { id: 'llama-3.3-70b-versatile', label: 'Llama 3.3 70B Versatile' },
] as const;

export interface ModelOption {
  id: string;
  label: string;
}

export function getSupportedGeminiModels(): ModelOption[] {
  const options: ModelOption[] = [...SUPPORTED_GEMINI_MODELS];
  if (env.geminiModel && !options.some((m) => m.id === env.geminiModel)) {
    options.push({ id: env.geminiModel, label: `${env.geminiModel} (.env)` });
  }
  return options;
}

export function getSupportedGroqModels(): ModelOption[] {
  const options: ModelOption[] = [...SUPPORTED_GROQ_MODELS];
  if (env.groqModel && !options.some((m) => m.id === env.groqModel)) {
    options.push({ id: env.groqModel, label: `${env.groqModel} (.env)` });
  }
  return options;
}

export function parseProviderEnvApiKeys(
  prefix: 'GEMINI_API_KEY' | 'GROQ_API_KEY',
  sourceEnv: NodeJS.ProcessEnv = process.env
): string[] {
  const keys: string[] = [];
  const addKey = (candidate: string) => {
    const trimmed = candidate.trim();
    if (trimmed && !keys.includes(trimmed)) {
      keys.push(trimmed);
    }
  };

  if (sourceEnv[prefix]) {
    addKey(sourceEnv[prefix]!);
  }

  const numberedRegex = new RegExp(`^${prefix}_(\\d+)$`, 'i');
  const numberedVars = Object.entries(sourceEnv)
    .filter(([name, value]) => numberedRegex.test(name) && Boolean(value?.trim()))
    .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }));

  for (const [, value] of numberedVars) {
    if (value) addKey(value);
  }

  const extra = (sourceEnv[`${prefix}S`] || '').trim();
  if (extra) {
    for (const part of extra.split(/[\s,;]+/)) {
      addKey(part);
    }
  }
  return keys;
}

export function parseEnvApiKeys(
  sourceEnv: NodeJS.ProcessEnv = process.env
): string[] {
  return parseProviderEnvApiKeys('GEMINI_API_KEY', sourceEnv);
}

export function parseEnvGroqKeys(
  sourceEnv: NodeJS.ProcessEnv = process.env
): string[] {
  return parseProviderEnvApiKeys('GROQ_API_KEY', sourceEnv);
}

export function normalizeCorsOrigin(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  if (trimmed === '*') return '*';

  if (trimmed.includes('*.')) {
    const withScheme = /^https?:\/\//i.test(trimmed)
      ? trimmed
      : `https://${trimmed}`;
    const match = withScheme.match(/^(https?):\/\/([^/]+)/i);
    if (!match) return null;
    return `${match[1].toLowerCase()}://${match[2].toLowerCase()}`;
  }

  const withScheme = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : /^(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(trimmed)
      ? `http://${trimmed}`
      : `https://${trimmed}`;

  try {
    return new URL(withScheme).origin;
  } catch {
    return null;
  }
}

export function parseOrigins(raw: string): string[] {
  const origins: string[] = [];
  for (const item of raw.split(',')) {
    const normalized = normalizeCorsOrigin(item);
    if (normalized && !origins.includes(normalized)) {
      origins.push(normalized);
    }
  }
  return origins;
}

const databaseUrl = (process.env.DATABASE_URL || '').trim();
const databaseDirectUrl =
  (process.env.DATABASE_DIRECT_URL || '').trim() || databaseUrl;
const enableInternalScheduler =
  (process.env.ENABLE_INTERNAL_SCHEDULER || 'true').trim().toLowerCase() !==
  'false';

export const env = {
  nodeEnv: (process.env.NODE_ENV || 'development').trim(),
  port: Number(process.env.PORT || 3001),
  host: '0.0.0.0',

  // Neon PostgreSQL
  databaseUrl,
  databaseDirectUrl,

  // Gemini & Groq AI
  geminiApiKey: (process.env.GEMINI_API_KEY || '').trim(),
  geminiApiKeys: parseEnvApiKeys(),
  geminiModel: (process.env.GEMINI_MODEL || 'gemini-3.5-flash').trim(),
  groqApiKeys: parseEnvGroqKeys(),
  groqModel: (process.env.GROQ_MODEL || 'llama-3.3-70b-versatile').trim(),
  geminiKeyEncryptionSecret: (
    process.env.GEMINI_KEY_ENCRYPTION_SECRET || ''
  ).trim(),

  // Telegram
  telegramBotToken: (process.env.TELEGRAM_BOT_TOKEN || '').trim(),

  // Cloudinary Storage
  cloudinaryCloudName: (process.env.CLOUDINARY_CLOUD_NAME || '')
    .trim()
    .replace(/^@+/, ''),
  cloudinaryApiKey: (process.env.CLOUDINARY_API_KEY || '').trim(),
  cloudinaryApiSecret: (process.env.CLOUDINARY_API_SECRET || '').trim(),
  cloudinaryBaseFolder: (
    process.env.CLOUDINARY_BASE_FOLDER || 'course-delivery'
  )
    .trim()
    .replace(/^\/+|\/+$/g, ''),

  // CORS, Cron & Master User Auth
  corsAllowedOrigins: parseOrigins(
    process.env.CORS_ALLOWED_ORIGINS || process.env.FRONTEND_URL || ''
  ),
  cronSecret: (process.env.CRON_SECRET || '').trim(),
  enableInternalScheduler,
  authUsername: (process.env.AUTH_USERNAME || '').trim(),
  authMasterPassword: (process.env.AUTH_MASTER_PASSWORD || '').trim(),
  authTokenSecret: (process.env.AUTH_TOKEN_SECRET || '').trim(),

  // Extraction & Scheduling
  pythonBin: (process.env.PYTHON_BIN || '').trim(),
  ocrModel: (process.env.OCR_MODEL || 'gemini-2.5-flash').trim(),
  defaultTimezone:
    (process.env.DEFAULT_TIMEZONE || '').trim() ||
    Intl.DateTimeFormat().resolvedOptions().timeZone ||
    'UTC',
  rootDir: ROOT_DIR,
  extractScriptPath: path.join(ROOT_DIR, 'extract.py'),
};
