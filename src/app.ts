import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import Fastify, { type FastifyError } from 'fastify';
import { config } from './config.js';
import { pool } from './infra/db.js';
import { redis } from './infra/redis.js';
import { attachPrincipal } from './lib/auth.js';
import { AppError, errorBody } from './lib/errors.js';
import { registerRateLimit } from './lib/rate-limit.js';
import { ErrorSchema, OfferSchema, OrderSchema } from './lib/schemas.js';
import { authRoutes } from './modules/auth/routes.js';
import { evalRoutes } from './modules/eval/routes.js';
import { opsRoutes } from './modules/ops/routes.js';
import { orderRoutes } from './modules/orders/routes.js';
import { paymentRoutes } from './modules/payments/routes.js';
import { riderRoutes } from './modules/riders/routes.js';
import { supportRoutes } from './modules/support/routes.js';
import { trackingRoutes } from './modules/tracking/routes.js';

const PG_ERRORS: Record<string, [number, string, string]> = {
  '23505': [409, 'CONFLICT', 'A conflicting record already exists'],
  '23514': [409, 'INVARIANT_VIOLATION', 'The change would violate a data invariant'],
  '22P02': [400, 'VALIDATION_ERROR', 'Malformed identifier or value'],
};

export async function buildApp() {
  const app = Fastify({
    logger: config.logLevel === 'silent' ? false : { level: config.logLevel },
    genReqId: (req) => (typeof req.headers['x-request-id'] === 'string' && req.headers['x-request-id'].slice(0, 64)) || randomUUID(),
    trustProxy: true,
    bodyLimit: 1024 * 1024,
    ajv: { customOptions: { allErrors: true, coerceTypes: 'array', useDefaults: true } },
  }).withTypeProvider<TypeBoxTypeProvider>();

  // Many clients send `Content-Type: application/json` with an empty body on bodiless POSTs
  // (e.g. /offers/:id/accept). Treat that as "no body" instead of failing the request.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const text = (body as string).trim();
    if (!text) return done(null, undefined);
    try {
      done(null, JSON.parse(text));
    } catch {
      done(new AppError(400, 'INVALID_JSON', 'Request body is not valid JSON'), undefined);
    }
  });

  app.addHook('onRequest', attachPrincipal);
  registerRateLimit(app);
  app.addHook('onSend', async (req, reply) => {
    reply.header('X-Request-Id', req.id);
  });

  await app.register(cors, {
    origin: true,
    exposedHeaders: ['X-Request-Id', 'Idempotent-Replayed', 'X-RateLimit-Limit', 'X-RateLimit-Remaining', 'X-RateLimit-Reset', 'Retry-After'],
  });

  app.addSchema(ErrorSchema);
  app.addSchema(OrderSchema);
  app.addSchema(OfferSchema);

  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Tomato Dispatch API',
        version: '1.0.0',
        description:
          'Food delivery backend: idempotent orders, a strict state machine, Redis GEO rider locations, queue-driven race-safe dispatch with 30 s offers, SSE live tracking with ETA, signed payment webhooks and grounded AI support.\n\n' +
          'Auth: `Authorization: Bearer <JWT>`. Get tokens from POST /api/auth/login, /api/auth/register or the /api/eval/actors test hook.\n\n' +
          'Errors always look like `{"error": {"code", "message", "details?", "request_id"}}`.',
      },
      components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
      tags: [
        { name: 'orders' },
        { name: 'tracking' },
        { name: 'riders' },
        { name: 'payments' },
        { name: 'support' },
        { name: 'auth' },
        { name: 'ops', description: 'Admin only' },
        { name: 'eval', description: 'Test hooks (EVAL_ENABLED=true)' },
        { name: 'system' },
      ],
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs', uiConfig: { docExpansion: 'list', deepLinking: true } });

  app.setErrorHandler((err: FastifyError | AppError | Error, req, reply) => {
    if (err instanceof AppError) {
      return reply.status(err.status).send(errorBody(err.code, err.message, req.id, err.details));
    }
    const fe = err as FastifyError;
    if (fe.validation) {
      const details = fe.validation.map((v) => ({
        field: (v.instancePath || '').replace(/^\//, '').replace(/\//g, '.') || (v.params as { missingProperty?: string })?.missingProperty || fe.validationContext,
        message: v.message,
      }));
      return reply.status(400).send(errorBody('VALIDATION_ERROR', `Invalid ${fe.validationContext ?? 'request'}`, req.id, details));
    }
    const pgCode = (err as { code?: string }).code;
    if (pgCode && PG_ERRORS[pgCode]) {
      const [status, code, message] = PG_ERRORS[pgCode];
      req.log.warn({ err }, 'database constraint');
      return reply.status(status).send(errorBody(code, message, req.id));
    }
    if (fe.statusCode && fe.statusCode >= 400 && fe.statusCode < 500) {
      const code = fe.statusCode === 413 ? 'PAYLOAD_TOO_LARGE' : fe.statusCode === 415 ? 'UNSUPPORTED_MEDIA_TYPE' : 'BAD_REQUEST';
      return reply.status(fe.statusCode).send(errorBody(code, fe.message, req.id));
    }
    req.log.error({ err }, 'unhandled error');
    return reply.status(500).send(errorBody('INTERNAL', 'Something went wrong', req.id));
  });

  app.setNotFoundHandler((req, reply) => reply.status(404).send(errorBody('NOT_FOUND', `Route ${req.method} ${req.url.split('?')[0]} not found`, req.id)));

  app.get('/health', { schema: { tags: ['system'], summary: 'Liveness' }, config: { rateLimit: false } }, async () => ({ status: 'ok', instance: config.instanceId }));
  app.get('/ready', { schema: { tags: ['system'], summary: 'Readiness: Postgres and Redis reachable' }, config: { rateLimit: false } }, async (_req, reply) => {
    const [db, r] = await Promise.allSettled([pool.query('SELECT 1'), redis.ping()]);
    const ok = db.status === 'fulfilled' && r.status === 'fulfilled';
    return reply.status(ok ? 200 : 503).send({ status: ok ? 'ready' : 'degraded', postgres: db.status === 'fulfilled', redis: r.status === 'fulfilled' });
  });

  await app.register(authRoutes);
  await app.register(orderRoutes);
  await app.register(trackingRoutes);
  await app.register(riderRoutes);
  await app.register(paymentRoutes);
  await app.register(supportRoutes);
  await app.register(opsRoutes);
  await app.register(evalRoutes);

  await app.register(fastifyStatic, { root: fileURLToPath(new URL('../public/', import.meta.url)), prefix: '/', index: ['index.html'] });

  return app;
}
