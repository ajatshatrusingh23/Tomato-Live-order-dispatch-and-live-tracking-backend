import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { channels, hub } from '../../infra/bus.js';
import { principalOf, requireRole } from '../../lib/auth.js';
import { IdParams, bearer, errorResponses } from '../../lib/schemas.js';
import { openSse } from '../../lib/sse.js';
import { getVisibleOrder } from '../orders/service.js';
import type { OrderRow } from '../orders/types.js';
import { getRiderLocation } from '../riders/location.js';
import { type TrackingContext, getContext, toContext } from './context.js';
import { etaFor } from './eta.js';

const TERMINAL = new Set(['DELIVERED', 'CANCELLED']);
const ETA_TICK_MS = 10_000;

async function snapshot(ctx: TrackingContext) {
  const rider = ctx.rider_id ? await getRiderLocation(ctx.rider_id) : null;
  const eta = TERMINAL.has(ctx.status) ? null : await etaFor(ctx, { rider, persist: false });
  return {
    order_id: ctx.id,
    status: ctx.status,
    payment_status: ctx.payment_status,
    dispatch_state: ctx.dispatch_state,
    rider: ctx.rider_id ? { id: ctx.rider_id, lat: rider?.lat ?? null, lng: rider?.lng ?? null, updated_at: rider ? new Date(rider.ts).toISOString() : null } : null,
    pickup: ctx.pickup,
    dropoff: ctx.drop,
    eta,
  };
}

export const trackingRoutes: FastifyPluginAsyncTypebox = async (app) => {
  app.get(
    '/api/orders/:id/track',
    {
      onRequest: requireRole(),
      schema: {
        tags: ['tracking'],
        summary: 'Live tracking stream (Server-Sent Events)',
        description: [
          'Auth: `Authorization: Bearer <jwt>` or `?access_token=<jwt>` (browsers\' EventSource cannot send headers).',
          'Events (each `data:` is JSON):',
          '- `snapshot` once on connect: status, rider position, pickup/dropoff, eta',
          '- `location` on every rider ping: lat, lng, heading, speed_mps, eta',
          '- `status` on every state change; `assigned` when a rider accepts; `dispatch` while searching for a rider',
          '- `eta` every 10 s (prep countdown, waiting time) even without pings',
          '- `end` after DELIVERED/CANCELLED, then the server closes the stream',
          'Comment lines (`: ping`) every 15 s keep proxies from closing idle streams.',
        ].join('\n'),
        security: bearer,
        params: IdParams,
        response: errorResponses(401, 403, 404),
      },
      config: { rateLimit: { bucket: 'track', max: 120, windowSec: 60 } },
    },
    async (req, reply) => {
      // Authorisation errors are returned as normal JSON before the stream is opened.
      const { order } = await getVisibleOrder(principalOf(req), req.params.id);
      const id = order.id;
      const stream = openSse(req, reply);
      const ctx = (await getContext(id)) ?? toContext(order as OrderRow);
      stream.send('snapshot', await snapshot(ctx));
      if (TERMINAL.has(ctx.status)) {
        stream.send('end', { order_id: id, status: ctx.status });
        return stream.close();
      }

      let ending = false;
      const sendEta = async () => {
        const c = await getContext(id);
        if (!c || stream.closed) return;
        if (TERMINAL.has(c.status)) return;
        stream.send('eta', { order_id: id, status: c.status, eta: await etaFor(c, { persist: false }) });
      };
      const unsub = await hub.subscribe(channels.order(id), (msg) => {
        stream.send(msg.event, msg.data);
        const status = (msg.data as { status?: string }).status;
        if (msg.event === 'status' && status && TERMINAL.has(status) && !ending) {
          ending = true;
          stream.send('end', { order_id: id, status });
          setTimeout(() => stream.close(), 250);
        } else if (msg.event === 'status' || msg.event === 'assigned') {
          void sendEta().catch(() => undefined);
        }
      });
      const tick = setInterval(() => void sendEta().catch(() => undefined), ETA_TICK_MS);
      stream.onClose(() => {
        clearInterval(tick);
        void unsub();
      });
    },
  );

  app.get(
    '/api/orders/:id/eta',
    { onRequest: requireRole(), schema: { tags: ['tracking'], summary: 'Current ETA and rider position (JSON polling alternative to SSE)', security: bearer, params: IdParams } },
    async (req) => {
      const { order } = await getVisibleOrder(principalOf(req), req.params.id);
      return snapshot((await getContext(order.id)) ?? toContext(order));
    },
  );
};
