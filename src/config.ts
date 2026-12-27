import { randomUUID } from 'node:crypto';

function str(name: string, fallback: string): string {
  const v = process.env[name];
  return v === undefined || v === '' ? fallback : v;
}

function int(name: string, fallback: number): number {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`env ${name} must be a number, got "${v}"`);
  return n;
}

function bool(name: string, fallback: boolean): boolean {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
}

const env = str('NODE_ENV', 'development');
const port = int('PORT', 3000);
const role = str('ROLE', 'all');
if (!['all', 'api', 'worker'].includes(role)) throw new Error(`ROLE must be all|api|worker, got "${role}"`);

const jwtSecret = str('JWT_SECRET', '');
if (!jwtSecret && env === 'production') throw new Error('JWT_SECRET is required in production');

export const config = {
  env,
  isTest: env === 'test',
  instanceId: randomUUID().slice(0, 8),
  port,
  host: str('HOST', '0.0.0.0'),
  role: role as 'all' | 'api' | 'worker',
  logLevel: str('LOG_LEVEL', env === 'test' ? 'silent' : 'info'),
  databaseUrl: str('DATABASE_URL', 'postgres://tomato:tomato@localhost:5435/tomato'),
  redisUrl: str('REDIS_URL', 'redis://localhost:6380/0'),
  redisPrefix: str('REDIS_PREFIX', 'tm:'),
  publicBaseUrl: str('PUBLIC_BASE_URL', `http://127.0.0.1:${port}`),

  jwtSecret: jwtSecret || 'dev-only-secret-do-not-use-in-production',
  jwtTtl: str('JWT_TTL', '7d'),
  admin: { email: str('ADMIN_EMAIL', ''), password: str('ADMIN_PASSWORD', '') },

  evalEnabled: bool('EVAL_ENABLED', false),
  rateLimitEnabled: bool('RATE_LIMIT_ENABLED', true),

  payments: {
    webhookSecret: str('PAYMENT_WEBHOOK_SECRET', 'whsec_aiopen_r2_test'),
    toleranceSec: int('WEBHOOK_TOLERANCE_SEC', 300),
    autoAcceptOnPayment: bool('AUTO_ACCEPT_ON_PAYMENT', true),
  },

  dispatch: {
    offerTtlSec: int('OFFER_TTL_SEC', 30),
    radiiKm: str('DISPATCH_RADII_KM', '3,6,10').split(',').map(Number),
    maxCandidates: int('DISPATCH_MAX_CANDIDATES', 25),
    riderOfflineSec: int('RIDER_OFFLINE_SEC', 60),
    retryBaseMs: int('DISPATCH_RETRY_BASE_MS', 1500),
    retryMaxMs: int('DISPATCH_RETRY_MAX_MS', 8000),
    workerConcurrency: int('DISPATCH_CONCURRENCY', 16),
    sweepIntervalMs: int('SWEEP_INTERVAL_MS', 2000),
    batching: bool('BATCHING_ENABLED', true),
    maxDetourSec: int('BATCH_MAX_DETOUR_SEC', 480),
    declineCooldownSec: int('DECLINE_COOLDOWN_SEC', 300),
  },

  eta: {
    defaultSpeedMps: 5.5, // ~20 km/h city scooter average
    minSpeedMps: 3,
    maxSpeedMps: 12,
    roadFactor: 1.35, // straight line -> road distance
    pickupHandlingSec: 90,
    dropHandlingSec: 60,
    dispatchEstimateSec: 60,
  },

  support: {
    model: str('SUPPORT_MODEL', 'claude-opus-5-5'),
    llmEnabled: bool('SUPPORT_LLM_ENABLED', true) && Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN),
    maxToolRounds: int('SUPPORT_MAX_TOOL_ROUNDS', 6),
  },
};

export type Config = typeof config;
