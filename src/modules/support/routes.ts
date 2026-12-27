import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { Type } from 'typebox';
import { principalOf, requireRole } from '../../lib/auth.js';
import { badRequest } from '../../lib/errors.js';
import { bearer, errorResponses } from '../../lib/schemas.js';
import { answerSupport } from './claude-agent.js';

const Ask = Type.Object(
  {
    question: Type.Optional(Type.String({ maxLength: 2000, examples: ['Where is my order?', 'Why is it late?'] })),
    order_id: Type.Optional(Type.String({ description: "Optional; defaults to the customer's latest open order" })),
  },
  { additionalProperties: true, description: 'message / query / orderId are accepted as aliases.' },
);

export const supportRoutes: FastifyPluginAsyncTypebox = async (app) => {
  app.post(
    '/api/support/ask',
    {
      onRequest: requireRole(),
      schema: {
        tags: ['support'],
        summary: 'AI support: "where is my order?", "why is it late?"',
        description:
          'Answers come only from tool calls over live order data (get_order_status, get_live_tracking, diagnose_delay, get_order_timeline). ' +
          'With ANTHROPIC_API_KEY set, Claude drives the tool loop and a grounding guard rejects any answer whose status or ETA does not match the tool outputs; ' +
          'otherwise a deterministic engine runs the same tools. The response includes every tool call made.',
        security: bearer,
        body: Ask,
        response: errorResponses(400, 401, 429),
      },
      config: { rateLimit: { bucket: 'support', max: 30, windowSec: 60 } },
    },
    async (req) => {
      const b = req.body as Record<string, unknown>;
      const question = [b.question, b.message, b.query, b.text].find((v) => typeof v === 'string' && v.trim()) as string | undefined;
      if (!question) throw badRequest('question is required', [{ field: 'question', message: 'is required' }]);
      const orderId = [b.order_id, b.orderId].find((v) => typeof v === 'string' && v) as string | undefined;
      return answerSupport(principalOf(req), question.trim(), orderId);
    },
  );
};
