import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_ERGO_MODEL, MASTER_KEY_BYTES, loadConfig } from '../../server/src/lib/config.js';

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'baby-model-config-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

describe('config', () => {
  it('uses the master key from the environment', () => {
    const key = 'a'.repeat(MASTER_KEY_BYTES * 2);
    const config = loadConfig({ DATA_DIR: tempDir(), MASTER_KEY: key });
    expect(config.masterKey.toString('hex')).toBe(key);
    expect(config.secureCookies).toBe(false);
    expect(config.databaseFile.endsWith('baby-model.db')).toBe(true);
  });

  it('rejects master keys of the wrong length', () => {
    expect(() => loadConfig({ DATA_DIR: tempDir(), MASTER_KEY: 'abcd' })).toThrow(/32 bytes/);
  });

  it('requires an explicit master key in production', () => {
    expect(() => loadConfig({ DATA_DIR: tempDir(), NODE_ENV: 'production' })).toThrow(
      /MASTER_KEY environment variable is required/,
    );
  });

  it('marks cookies as secure in production', () => {
    const config = loadConfig({
      DATA_DIR: tempDir(),
      NODE_ENV: 'production',
      MASTER_KEY: 'b'.repeat(MASTER_KEY_BYTES * 2),
      DATABASE_FILE: 'custom.db',
      MAX_UPLOAD_BYTES: '1024',
      SESSION_TTL_MS: '5000',
      MAX_TRAINING_WORDS: '20000',
    });
    expect(config.secureCookies).toBe(true);
    expect(config.maxUploadBytes).toBe(1024);
    expect(config.sessionTtlMs).toBe(5000);
    expect(config.maxTrainingWords).toBe(20000);
    expect(path.isAbsolute(config.databaseFile)).toBe(true);
  });

  it('falls back to defaults for invalid numeric limits', () => {
    const config = loadConfig({
      DATA_DIR: tempDir(),
      MASTER_KEY: 'c'.repeat(MASTER_KEY_BYTES * 2),
      MAX_UPLOAD_BYTES: '',
      SESSION_TTL_MS: 'not-a-number',
      MAX_TRAINING_WORDS: '-1',
    });
    expect(config.maxUploadBytes).toBe(2 * 1024 * 1024);
    expect(config.sessionTtlMs).toBe(12 * 60 * 60 * 1000);
    expect(config.maxTrainingWords).toBe(100_000);
  });

  it('falls back to a data directory inside the working directory', () => {
    const cwd = process.cwd();
    const dir = tempDir();
    try {
      process.chdir(dir);
      const config = loadConfig({});
      expect(config.dataDir).toBe(path.join(fs.realpathSync(dir), 'data'));
    } finally {
      process.chdir(cwd);
    }
  });

  it('generates and reuses a development master key file', () => {
    const dir = tempDir();
    const first = loadConfig({ DATA_DIR: dir });
    const keyFile = path.join(dir, 'master.key');
    expect(fs.statSync(keyFile).mode & 0o777).toBe(0o600);
    const second = loadConfig({ DATA_DIR: dir });
    expect(second.masterKey.equals(first.masterKey)).toBe(true);
  });

  describe('Amazon Ergo', () => {
    const KEY = 'd'.repeat(MASTER_KEY_BYTES * 2);

    it('stays off unless a base URL is set', () => {
      const config = loadConfig({ DATA_DIR: tempDir(), MASTER_KEY: KEY, ERGO_BASE_URL: ' ', ERGO_API_KEY: 'key' });
      expect(config.ergo).toBeUndefined();
    });

    it('defaults to Ergo on Amazon Bedrock', () => {
      const config = loadConfig({
        DATA_DIR: tempDir(),
        MASTER_KEY: KEY,
        ERGO_BASE_URL: ' https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/ ',
        ERGO_API_KEY: ' bedrock-api-key ',
      });
      expect(config.ergo).toEqual({
        baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1',
        apiKey: 'bedrock-api-key',
        model: DEFAULT_ERGO_MODEL,
        reasoningEffort: 'low',
        timeoutMs: 30_000,
      });
    });

    it('reaches a self-hosted server over plain http only on this machine', () => {
      const config = loadConfig({
        DATA_DIR: tempDir(),
        MASTER_KEY: KEY,
        ERGO_BASE_URL: 'http://localhost:8000/v1',
        ERGO_API_KEY: ' ',
        ERGO_MODEL: 'Amazon-FMR/Ergo',
        ERGO_REASONING_EFFORT: 'high',
        ERGO_TIMEOUT_MS: '120000',
      });
      expect(config.ergo).toEqual({
        baseUrl: 'http://localhost:8000/v1',
        model: 'Amazon-FMR/Ergo',
        reasoningEffort: 'high',
        timeoutMs: 120_000,
      });
      for (const host of ['127.0.0.1:8000', '[::1]:8000']) {
        const local = loadConfig({ DATA_DIR: tempDir(), MASTER_KEY: KEY, ERGO_BASE_URL: `http://${host}/v1` });
        expect(local.ergo?.baseUrl).toBe(`http://${host}/v1`);
      }
    });

    it('reaches a server inside an AWS AI Factory over https, labelled with where it runs', () => {
      const config = loadConfig({
        DATA_DIR: tempDir(),
        MASTER_KEY: KEY,
        ERGO_BASE_URL: 'https://ergo.factory.internal:8443/v1',
        ERGO_MODEL: ' Amazon-FMR/Ergo ',
        ERGO_LOCATION: ' our data center ',
      });
      expect(config.ergo).toEqual({
        baseUrl: 'https://ergo.factory.internal:8443/v1',
        model: 'Amazon-FMR/Ergo',
        location: 'our data center',
        reasoningEffort: 'low',
        timeoutMs: 30_000,
      });
      const unlabelled = loadConfig({
        DATA_DIR: tempDir(),
        MASTER_KEY: KEY,
        ERGO_BASE_URL: 'https://ergo.factory.internal/v1',
        ERGO_LOCATION: ' ',
      });
      expect(unlabelled.ergo).not.toHaveProperty('location');
    });

    it('refuses settings that would expose questions or cannot work, before touching the disk', () => {
      const https = 'https://ergo.example/v1';
      const cases: Array<[Record<string, string>, RegExp]> = [
        [{ ERGO_BASE_URL: 'ergo.example/v1' }, /^ERGO_BASE_URL must be an absolute http or https URL$/],
        [{ ERGO_BASE_URL: 'ftp://ergo.example/v1' }, /^ERGO_BASE_URL must be an absolute http or https URL$/],
        [{ ERGO_BASE_URL: 'https://user:secret@ergo.example/v1' }, /must not contain credentials/],
        [{ ERGO_BASE_URL: 'https://:secret@ergo.example/v1' }, /must not contain credentials/],
        [{ ERGO_BASE_URL: 'http://ergo.example/v1' }, /must use https unless it points at this machine/],
        [{ ERGO_BASE_URL: 'http://127.0.0.1.example/v1' }, /must use https unless it points at this machine/],
        [
          { ERGO_BASE_URL: https, ERGO_REASONING_EFFORT: 'none' },
          /^ERGO_REASONING_EFFORT must be one of low, medium, high, xhigh, max$/,
        ],
        ...[
          'x'.repeat(101),
          'our\ndata center',
          'our data\u0007center',
          'our\u2028data center',
          'our\u2029data center',
        ].map(
          (location): [Record<string, string>, RegExp] => [
            { ERGO_BASE_URL: https, ERGO_LOCATION: location },
            /^ERGO_LOCATION must be at most 100 characters on a single line$/,
          ],
        ),
        ...['soon', '0', '1.5', '600001'].map(
          (timeout): [Record<string, string>, RegExp] => [
            { ERGO_BASE_URL: https, ERGO_TIMEOUT_MS: timeout },
            /^ERGO_TIMEOUT_MS must be a whole number of milliseconds from 1 to 600000$/,
          ],
        ),
      ];
      for (const [env, message] of cases) {
        const dataDir = path.join(tempDir(), 'data');
        expect(() => loadConfig({ DATA_DIR: dataDir, MASTER_KEY: KEY, ...env })).toThrow(message);
        expect(fs.existsSync(dataDir)).toBe(false);
      }
    });
  });
});
