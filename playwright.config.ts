import { defineConfig } from '@playwright/test';

const PORT = Number(process.env.E2E_PORT ?? 4173);
/** A local stand-in for Amazon Ergo, and a second portal configured to ask it. */
const FAKE_ERGO_PORT = PORT + 1;
const ERGO_PORT = PORT + 2;
const RUN = Date.now();
const LIMITS = { AUTH_RATE_LIMIT: '1000', GLOBAL_RATE_LIMIT: '1000' };

export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 60_000,
  fullyParallel: false,
  workers: 1,
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : [['list']],
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    viewport: { width: 1280, height: 900 },
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  webServer: [
    {
      command: `npx tsx server/src/index.ts`,
      url: `http://127.0.0.1:${PORT}/api/health`,
      reuseExistingServer: false,
      env: {
        ...LIMITS,
        PORT: String(PORT),
        DATA_DIR: '.e2e-data',
        DATABASE_FILE: `.e2e-data/e2e-${RUN}.db`,
        // Ergo stays off here even when the shell running the tests configures it.
        ERGO_BASE_URL: '',
      },
    },
    {
      command: `npx tsx tests/e2e/fake-ergo.ts`,
      url: `http://127.0.0.1:${FAKE_ERGO_PORT}/health`,
      reuseExistingServer: false,
      env: { FAKE_ERGO_PORT: String(FAKE_ERGO_PORT) },
    },
    {
      command: `npx tsx server/src/index.ts`,
      url: `http://127.0.0.1:${ERGO_PORT}/api/health`,
      reuseExistingServer: false,
      env: {
        ...LIMITS,
        PORT: String(ERGO_PORT),
        // A data directory of its own, so the two portals never race to create a master key.
        DATA_DIR: '.e2e-data/ergo',
        DATABASE_FILE: `.e2e-data/ergo/e2e-${RUN}.db`,
        ERGO_BASE_URL: `http://127.0.0.1:${FAKE_ERGO_PORT}/v1`,
        ERGO_API_KEY: 'e2e-ergo-key',
        ERGO_MODEL: '',
        ERGO_LOCATION: '',
        ERGO_REASONING_EFFORT: '',
        ERGO_TIMEOUT_MS: '',
      },
    },
  ],
});
