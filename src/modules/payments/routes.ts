import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { Type } from 'typebox';
import { config } from '../../config.js';
import { enqueueMockPayment } from '../../infra/queue.js';
import { principalOf, requireRole } from '../../lib/auth.js';
import { badRequest, conflict, forbidden } from '../../lib/errors.js';
import { bearer, errorResponses } from '../../lib/schemas.js';
import { getVisibleOrder } from '../orders/service.js';
import { handleWebhook } from './service.js';

const WebhookDoc = Type.Object({
  id: Type.String({ examples: ['evt_123'] }),
  type: Type.String({ examples: ['payment.succeeded', 'payment.failed'] }),
  data: Type.Object({ order_id: Type.String(), amount: Type.Number({ description: 'Order total, major units' }) }, { additionalProperties: true }),
});

export const paymentRoutes: FastifyPluginAsyncTypebox = async (app) => {
  // This plugin is encapsulated: only routes registered here receive the raw request bytes,
  // which the HMAC must be computed over (re-serialised JSON would not match).
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: 256 * 1024 }, (_req, body, done) => done(null, body));

  app.post(
    '/api/payments/webhook',
    {
      schema: {
        tags: ['payments'],
        summary: 'Payment provider webhook (signed)',
        description:
          'Header `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. ' +
          'Forged → 401 SIGNATURE_INVALID; timestamp older than 5 min → 401 SIGNATURE_EXPIRED; byte-identical re-send → 409 WEBHOOK_REPLAYED; ' +
          'same event id re-signed by the provider (a retry) → 200 with duplicate: true and no side effects. payment.succeeded marks the order PAID and accepts it.',
        headers: Type.Object({ 'x-signature': Type.Optional(Type.String()) }, { additionalProperties: true }),
        body: WebhookDoc,
        response: errorResponses(400, 401, 404, 409),
      },
      // The schema above documents the payload; validation happens after the signature check.
      validatorCompiler: () => () => true,
      config: { rateLimit: { bucket: 'webhook', max: 6000, windowSec: 60 } },
    },
    async (req) => {
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(typeof req.body === 'string' ? req.body : '');
      if (!raw.length) throw badRequest('Webhook body is empty');
      return handleWebhook(raw, req.headers['x-signature'] as string | undefined);
    },
  );

  app.post(
    '/api/payments/mock/checkout',
    {
      onRequest: requireRole('customer', 'admin'),
      schema: {
        tags: ['payments'],
        summary: 'Pay for an order with the mock provider',
        description: 'The mock provider calls the signed webhook asynchronously (~0.5 s), like a real PSP. outcome=failed simulates a declined card.',
        security: bearer,
        body: Type.Object({ order_id: Type.String(), outcome: Type.Optional(Type.Union([Type.Literal('succeeded'), Type.Literal('failed')])) }),
        response: errorResponses(400, 401, 403, 404, 409),
      },
      validatorCompiler: () => () => true,
    },
    async (req, reply) => {
      let body: { order_id?: unknown; outcome?: unknown };
      try {
        body = JSON.parse((req.body as unknown as Buffer).toString('utf8') || '{}');
      } catch {
        throw badRequest('Body must be JSON');
      }
      if (typeof body.order_id !== 'string') throw badRequest('order_id is required', [{ field: 'order_id', message: 'is required' }]);
      const p = principalOf(req);
      const { order } = await getVisibleOrder(p, body.order_id);
      if (p.role === 'customer' && order.customer_id !== p.id) throw forbidden('Not your order', 'NOT_ORDER_PARTICIPANT');
      if (order.payment_status !== 'PENDING') throw conflict('ALREADY_PAID', `Payment is already ${order.payment_status}`);
      const outcome = body.outcome === 'failed' ? 'failed' : 'succeeded';
      await enqueueMockPayment(order.id, order.total_cents / 100, outcome);
      return reply.status(202).send({ order_id: order.id, amount: order.total_cents / 100, outcome, webhook: `${config.publicBaseUrl}/api/payments/webhook`, status: 'pending' });
    },
  );
};

