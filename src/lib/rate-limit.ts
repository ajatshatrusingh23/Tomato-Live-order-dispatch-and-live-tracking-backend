import type { FastifyInstance, FastifyRequest } from 'fastify';
import { config } from '../config.js';
import { K, redis } from '../infra/redis.js';
import { AppError } from './errors.js';

export interface RateLimitRule {
  bucket: string;
  max: number;
  windowSec: number;
}

declare module 'fastify' {
  interface FastifyContextConfig {
    rateLimit?: RateLimitRule | false;
  }
}

// Generous by default (a client polling hundreds of orders must not be throttled); the tight
// limits sit on the routes where they protect something: login, support (LLM cost), pings.
const DEFAULT_RULE: RateLimitRule = { bucket: 'api', max: Number(process.env.RATE_LIMIT_DEFAULT_PER_MIN ?? 12_000), windowSec: 60 };

// Fixed window counter; INCR + PEXPIRE must be atomic or a crash between them leaks a key forever.
const SCRIPT = `
local c = redis.call('INCR', KEYS[1])
if c == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
return {c, redis.call('PTTL', KEYS[1])}
`;

function keyFor(req: FastifyRequest): string {
  return req.principal ? `u:${req.principal.id}` : `ip:${req.ip}`;
}

/**
 * Per-user (or per-IP when anonymous) rate limiting backed by Redis, so the limit holds
 * across every API instance. Routes override with `config: { rateLimit: {...} | false }`.
 * Fails open: if Redis is unavailable we serve the request rather than take the API down.
 */
export function registerRateLimit(app: FastifyInstance): void {
  if (!config.rateLimitEnabled) return;
  app.addHook('onRequest', async (req, reply) => {
    const routeRule = req.routeOptions.config?.rateLimit;
    if (routeRule === false) return;
    const rule = routeRule ?? DEFAULT_RULE;
    const window = Math.floor(Date.now() / (rule.windowSec * 1000));
    let count: number;
    let ttlMs: number;
    try {
      [count, ttlMs] = (await redis.eval(SCRIPT, 1, K.rate(rule.bucket, keyFor(req), window), rule.windowSec * 1000)) as [number, number];
    } catch {
      return;
    }
    const remaining = Math.max(0, rule.max - count);
    const resetSec = Math.ceil(Math.max(ttlMs, 0) / 1000);
    reply.header('X-RateLimit-Limit', rule.max);
    reply.header('X-RateLimit-Remaining', remaining);
    reply.header('X-RateLimit-Reset', resetSec);
    if (count > rule.max) {
      reply.header('Retry-After', resetSec);
      throw new AppError(429, 'RATE_LIMITED', `Rate limit exceeded for ${rule.bucket}: ${rule.max} requests per ${rule.windowSec}s`, {
        bucket: rule.bucket,
        limit: rule.max,
        window_sec: rule.windowSec,
        retry_after_sec: resetSec,
      });
    }
  });
}
