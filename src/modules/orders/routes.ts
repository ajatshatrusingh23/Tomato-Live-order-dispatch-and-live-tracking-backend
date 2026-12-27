import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { Type } from 'typebox';
import { many, pool } from '../../infra/db.js';
import { principalOf, requireRole } from '../../lib/auth.js';
import { IdParams, bearer, errorResponses } from '../../lib/schemas.js';
import { toContext } from '../tracking/context.js';
import { etaFor } from '../tracking/eta.js';
import { serializeOrder } from './serialize.js';
import { assertCustomer, createOrder, getVisibleOrder, listOrders, transitionOrder } from './service.js';
import { parseStatus } from './state-machine.js';

const Point = Type.Object({ lat: Type.Number(), lng: Type.Number(), address: Type.Optional(Type.String()) }, { additionalProperties: true });
const Item = Type.Object(
  {
    menu_item_id: Type.Optional(Type.String({ description: 'Menu item id, or omit and give a name' })),
    name: Type.Optional(Type.String()),
    quantity: Type.Optional(Type.Integer({ description: '1-50, default 1 (qty also accepted)' })),
    price: Type.Optional(Type.Number({ description: 'Only used for off-menu items; menu items are priced server-side' })),
  },
  { additionalProperties: true },
);

const CreateOrder = Type.Object(
  {
    restaurant_id: Type.Optional(Type.String({ description: 'Required (restaurantId also accepted)' })),
    items: Type.Optional(Type.Array(Type.Union([Item, Type.String()]), { description: 'Defaults to the restaurant signature dish if omitted' })),
    delivery: Type.Optional(Point),
    notes: Type.Optional(Type.String({ maxLength: 500 })),
  },
  { additionalProperties: true, description: 'Aliases accepted: dropoff/location/address for delivery, qty for quantity.' },
);

const Status = Type.Object({
  status: Type.String({ description: 'ACCEPTED | READY | PICKED_UP | DELIVERED | CANCELLED (case-insensitive)' }),
  reason: Type.Optional(Type.String({ maxLength: 300 })),
});

export const orderRoutes: FastifyPluginAsyncTypebox = async (app) => {
  app.post(
    '/api/orders',
    {
      onRequest: requireRole('customer'),
      schema: {
        tags: ['orders'],
        summary: 'Place an order (idempotent)',
        description:
          'Requires an `Idempotency-Key` header. Retrying with the same key and body returns the same order (header `Idempotent-Replayed: true`); the same key with a different body is rejected with 422.',
        security: bearer,
        headers: Type.Object({ 'idempotency-key': Type.Optional(Type.String()) }, { additionalProperties: true }),
        body: CreateOrder,
        response: { 201: Type.Ref('Order'), ...errorResponses(400, 401, 403, 422) },
      },
      config: { rateLimit: { bucket: 'orders', max: 600, windowSec: 60 } },
    },
    async (req, reply) => {
      const p = principalOf(req);
      assertCustomer(p);
      const { order, replayed } = await createOrder(p, req.headers['idempotency-key'] as string | undefined, req.body);
      if (replayed) reply.header('Idempotent-Replayed', 'true');
      return reply.status(201).send(serializeOrder(order));
    },
  );

  app.get(
    '/api/orders',
    {
      onRequest: requireRole(),
      schema: {
        tags: ['orders'],
        summary: "List the caller's orders (customers: theirs, restaurants: theirs, riders: assigned, admin: all)",
        security: bearer,
        querystring: Type.Object({ status: Type.Optional(Type.String()), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })) }),
      },
    },
    async (req) => {
      const rows = await listOrders(principalOf(req), req.query);
      return { orders: rows.map((o) => serializeOrder(o)) };
    },
  );

  app.get(
    '/api/orders/:id',
    {
      onRequest: requireRole(),
      schema: { tags: ['orders'], summary: 'Get one order with its live ETA', security: bearer, params: IdParams, response: { 200: Type.Ref('Order'), ...errorResponses(401, 403, 404) } },
    },
    async (req) => {
      const { order, offer } = await getVisibleOrder(principalOf(req), req.params.id);
      const terminal = order.status === 'DELIVERED' || order.status === 'CANCELLED';
      const eta = terminal ? null : await etaFor(toContext(order), { persist: false });
      return serializeOrder(order, { eta, offer });
    },
  );

  app.post(
    '/api/orders/:id/status',
    {
      onRequest: requireRole(),
      schema: {
        tags: ['orders'],
        summary: 'Move an order through the state machine',
        description:
          'PLACED → ACCEPTED (restaurant, after payment) → READY (restaurant) → PICKED_UP (assigned rider) → DELIVERED (assigned rider). ' +
          'CANCELLED: customer while PLACED/ACCEPTED, restaurant/admin until PICKED_UP. Illegal transitions return 409 ILLEGAL_TRANSITION, wrong role 403. ' +
          'Re-sending the current status is a no-op 200 so retries are safe.',
        security: bearer,
        params: IdParams,
        body: Status,
        response: { 200: Type.Ref('Order'), ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req, reply) => {
      const to = parseStatus(req.body.status);
      const { order, noop } = await transitionOrder(principalOf(req), req.params.id, to, req.body.reason);
      if (noop) reply.header('Idempotent-Replayed', 'true');
      return serializeOrder(order);
    },
  );

  app.get(
    '/api/orders/:id/events',
    { onRequest: requireRole(), schema: { tags: ['orders'], summary: 'Order timeline (status changes, payments, offers)', security: bearer, params: IdParams } },
    async (req) => {
      const { order } = await getVisibleOrder(principalOf(req), req.params.id);
      const events = await many(pool, 'SELECT id, type, from_status, to_status, actor_role, actor_id, data, created_at FROM order_events WHERE order_id = $1 ORDER BY id', [order.id]);
      return { order_id: order.id, status: order.status, events };
    },
  );
};
