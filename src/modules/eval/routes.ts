import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { Type } from 'typebox';
import { config } from '../../config.js';
import { notFound } from '../../lib/errors.js';
import { errorResponses } from '../../lib/schemas.js';
import { createActors } from './actors.js';

const Body = Type.Object({
  riders: Type.Optional(Type.Integer({ minimum: 0, maximum: 2000, default: 0 })),
  restaurants: Type.Optional(Type.Integer({ minimum: 0, maximum: 500, default: 0 })),
  customers: Type.Optional(Type.Integer({ minimum: 0, maximum: 5000, default: 0 })),
  near: Type.Optional(
    Type.Object({
      lat: Type.Number({ minimum: -90, maximum: 90 }),
      lng: Type.Number({ minimum: -180, maximum: 180 }),
    }),
  ),
  rider_capacity: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, default: 2 })),
  admin: Type.Optional(Type.Boolean({ description: 'Also return an admin token (for /api/ops/*)' })),
});

const Actor = Type.Object({ id: Type.String(), token: Type.String() }, { additionalProperties: true });

export const evalRoutes: FastifyPluginAsyncTypebox = async (app) => {
  app.post(
    '/api/eval/actors',
    {
      schema: {
        tags: ['eval'],
        summary: 'Test hook: create riders, restaurants and customers near a point',
        description: 'Enabled only when EVAL_ENABLED=true. Riders start online at a random point within 3 km of `near` (Bengaluru centre by default).',
        body: Body,
        response: {
          201: Type.Object(
            {
              riders: Type.Array(Type.Object({ id: Type.String(), token: Type.String(), capacity: Type.Integer() }, { additionalProperties: true })),
              restaurants: Type.Array(Actor),
              customers: Type.Array(Actor),
            },
            { additionalProperties: true },
          ),
          ...errorResponses(400, 404),
        },
      },
      config: { rateLimit: false },
    },
    async (req, reply) => {
      if (!config.evalEnabled) throw notFound('Route');
      const b = req.body;
      const actors = await createActors({
        riders: b.riders ?? 0,
        restaurants: b.restaurants ?? 0,
        customers: b.customers ?? 0,
        near: b.near ?? { lat: 12.9716, lng: 77.5946 },
        riderCapacity: b.rider_capacity ?? 2,
        admin: b.admin,
      });
      return reply.status(201).send(actors);
    },
  );
};
