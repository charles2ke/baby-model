import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/** The reasoning effort levels Amazon Ergo accepts. */
export const ERGO_REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ErgoReasoningEffort = (typeof ERGO_REASONING_EFFORTS)[number];

/** How to reach Amazon Ergo through an OpenAI-compatible Chat Completions API. */
export interface ErgoConfig {
  /** API root without a trailing slash, such as Amazon Bedrock's `…/openai/v1`. */
  baseUrl: string;
  /** Bearer token sent with every request: a Bedrock API key, or a self-hosted server's key. */
  apiKey?: string;
  /** Model or inference profile ID. */
  model: string;
  /** Operator-set label for where the server runs, such as `our data center`, shown next to its host. */
  location?: string;
  reasoningEffort: ErgoReasoningEffort;
  /** How long to wait for an answer before quoting the documents instead. */
  timeoutMs: number;
}

export interface AppConfig {
  /** Directory holding the SQLite database and the development master key. */
  dataDir: string;
  /** Absolute path of the SQLite database file. */
  databaseFile: string;
  /** 32 byte master key used to wrap per-user data encryption keys. */
  masterKey: Buffer;
  /** True when the server runs behind HTTPS and must set `Secure` cookies. */
  secureCookies: boolean;
  /** Maximum accepted upload size in bytes. */
  maxUploadBytes: number;
  /** Session lifetime in milliseconds. */
  sessionTtlMs: number;
  /** Most words a language model may learn from, which bounds how long training blocks the server. */
  maxTrainingWords: number;
  /** When set, Amazon Ergo writes answers from the passages that best match a question. */
  ergo?: ErgoConfig;
}

export const MASTER_KEY_BYTES = 32;
const DEFAULT_MAX_UPLOAD_BYTES = 2 * 1024 * 1024;
const DEFAULT_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const DEFAULT_MAX_TRAINING_WORDS = 100_000;
/** The global cross-region inference profile of Ergo on Amazon Bedrock. */
export const DEFAULT_ERGO_MODEL = 'global.amazon.ergo-1.0';
/** Under the 60 second read timeout common to reverse proxies, so a slow reply falls back instead of failing. */
const DEFAULT_ERGO_TIMEOUT_MS = 30_000;
const MAX_ERGO_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_ERGO_LOCATION_LENGTH = 100;
/** Hosts that plain HTTP may reach: passages and the API key never cross the network unencrypted. */
const LOOPBACK_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/;

function positiveNumberOrDefault(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function isReasoningEffort(value: string): value is ErgoReasoningEffort {
  return (ERGO_REASONING_EFFORTS as readonly string[]).includes(value);
}

function readErgoTimeout(value: string | undefined): number {
  if (!value?.trim()) {
    return DEFAULT_ERGO_TIMEOUT_MS;
  }
  const timeout = Number(value);
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > MAX_ERGO_TIMEOUT_MS) {
    throw new Error(
      `ERGO_TIMEOUT_MS must be a whole number of milliseconds from 1 to ${MAX_ERGO_TIMEOUT_MS}`,
    );
  }
  return timeout;
}

function readErgoLocation(value: string | undefined): string | undefined {
  const location = value?.trim();
  if (!location) {
    return undefined;
  }
  // Shown to users as plain text in a sentence, so keep it one short line.
  if (location.length > MAX_ERGO_LOCATION_LENGTH || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(location)) {
    throw new Error(
      `ERGO_LOCATION must be at most ${MAX_ERGO_LOCATION_LENGTH} characters on a single line`,
    );
  }
  return location;
}

/** Reads the Ergo settings, which are off unless `ERGO_BASE_URL` is set. */
function readErgo(env: NodeJS.ProcessEnv): ErgoConfig | undefined {
  const baseUrl = env.ERGO_BASE_URL?.trim();
  if (!baseUrl) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error('ERGO_BASE_URL must be an absolute http or https URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('ERGO_BASE_URL must be an absolute http or https URL');
  }
  if (url.username || url.password) {
    throw new Error('ERGO_BASE_URL must not contain credentials; set ERGO_API_KEY instead');
  }
  if (url.protocol === 'http:' && !LOOPBACK_HOST.test(url.hostname)) {
    throw new Error(
      'ERGO_BASE_URL must use https unless it points at this machine (localhost, 127.0.0.1 or [::1])',
    );
  }
  const reasoningEffort = env.ERGO_REASONING_EFFORT?.trim() || 'low';
  if (!isReasoningEffort(reasoningEffort)) {
    throw new Error(`ERGO_REASONING_EFFORT must be one of ${ERGO_REASONING_EFFORTS.join(', ')}`);
  }
  const apiKey = env.ERGO_API_KEY?.trim();
  const location = readErgoLocation(env.ERGO_LOCATION);
  return {
    baseUrl: url.href.replace(/\/+$/, ''),
    ...(apiKey ? { apiKey } : {}),
    model: env.ERGO_MODEL?.trim() || DEFAULT_ERGO_MODEL,
    ...(location ? { location } : {}),
    reasoningEffort,
    timeoutMs: readErgoTimeout(env.ERGO_TIMEOUT_MS),
  };
}

function readMasterKey(env: NodeJS.ProcessEnv, dataDir: string, isProduction: boolean): Buffer {
  const fromEnv = env.MASTER_KEY;
  if (fromEnv) {
    const key = Buffer.from(fromEnv, 'hex');
    if (key.length !== MASTER_KEY_BYTES) {
      throw new Error(`MASTER_KEY must be ${MASTER_KEY_BYTES} bytes encoded as hex`);
    }
    return key;
  }
  if (isProduction) {
    throw new Error('MASTER_KEY environment variable is required in production');
  }
  const keyFile = path.join(dataDir, 'master.key');
  if (fs.existsSync(keyFile)) {
    return Buffer.from(fs.readFileSync(keyFile, 'utf8').trim(), 'hex');
  }
  const generated = crypto.randomBytes(MASTER_KEY_BYTES);
  fs.writeFileSync(keyFile, generated.toString('hex'), { mode: 0o600 });
  return generated;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const isProduction = env.NODE_ENV === 'production';
  // Read first, so a mistake in the Ergo settings stops the server before it touches the disk.
  const ergo = readErgo(env);
  const dataDir = path.resolve(env.DATA_DIR ?? path.join(process.cwd(), 'data'));
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  return {
    dataDir,
    databaseFile: env.DATABASE_FILE
      ? path.resolve(env.DATABASE_FILE)
      : path.join(dataDir, 'baby-model.db'),
    masterKey: readMasterKey(env, dataDir, isProduction),
    secureCookies: isProduction,
    maxUploadBytes: positiveNumberOrDefault(env.MAX_UPLOAD_BYTES, DEFAULT_MAX_UPLOAD_BYTES),
    sessionTtlMs: positiveNumberOrDefault(env.SESSION_TTL_MS, DEFAULT_SESSION_TTL_MS),
    maxTrainingWords: positiveNumberOrDefault(env.MAX_TRAINING_WORDS, DEFAULT_MAX_TRAINING_WORDS),
    ...(ergo ? { ergo } : {}),
  };
}
