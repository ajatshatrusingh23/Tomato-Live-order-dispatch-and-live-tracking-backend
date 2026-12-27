import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    globalSetup: ['tests/global-setup.ts'],
    // Files share one database and one fixed port, so they run one after another.
    fileParallelism: false,
    testTimeout: 40_000,
    hookTimeout: 40_000,
    env: {
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      PORT: '3999',
      DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgres://tomato:tomato@localhost:5435/tomato_test',
      REDIS_URL: process.env.TEST_REDIS_URL ?? 'redis://localhost:6380/1',
      JWT_SECRET: 'test-secret',
      PAYMENT_WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
      EVAL_ENABLED: 'true',
      OFFER_TTL_SEC: '3',
      SWEEP_INTERVAL_MS: '500',
      DISPATCH_RETRY_BASE_MS: '300',
      DISPATCH_RETRY_MAX_MS: '1500',
      ANTHROPIC_API_KEY: '',
    },
  },
});
