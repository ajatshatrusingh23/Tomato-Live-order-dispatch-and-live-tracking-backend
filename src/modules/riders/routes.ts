import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { Type } from 'typebox';
import { isUuid, many, one, pool } from '../../infra/db.js';
import { channels, hub } from '../../infra/bus.js';
import { enqueueRiderAvailable } from '../../infra/queue.js';
import { K, redis } from '../../infra/redis.js';
import { assertSelfOrAdmin, principalOf, requireRole } from '../../lib/auth.js';
import { badRequest, notFound } from '../../lib/errors.js';
import { isLat, isLng } from '../../lib/geo.js';
import { RiderOfferParams, IdParams, bearer, errorResponses } from '../../lib/schemas.js';
import { openSse } from '../../lib/sse.js';
import { acceptOffer, declineOffer, listPendingOffers } from '../dispatch/offers.js';
import { serializeOffer, serializeOrder } from '../orders/serialize.js';
import { publishRiderLocation } from '../tracking/publisher.js';
import { getRiderLocation, ingestPing, nearbyRiders } from './location.js';
import { markOnline } from './presence.js';

const Ping = Type.Object(
  {
    lat: Type.Optional(Type.Number({ minimum: -90, maximum: 90 })),
    lng: Type.Optional(Type.Number({ minimum: -180, maximum: 180 })),
    heading: Type.Optional(Type.Number({ minimum: 0, maximum: 360 })),
    speed: Type.Optional(Type.Number({ minimum: 0, maximum: 70, description: 'm/s, if the device reports it' })),
    accuracy: Type.Optional(Type.Number({ minimum: 0 })),
    timestamp: Type.Optional(Type.Union([Type.Number(), Type.String()], { description: 'When the fix was taken (epoch ms/s or ISO). Older-than-last fixes are ignored.' })),
  },
  { additionalProperties: true },
);

function parseTs(v: unknown): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v === 'number') return v < 1e12 ? v * 1000 : v;
  const n = Number(v);
  if (Number.isFinite(n)) return n < 1e12 ? n * 1000 : n;
  const d = Date.parse(String(v));
  return Number.isNaN(d) ? undefined : d;
}

export const riderRoutes: FastifyPluginAsyncTypebox = async (app) => {
  app.post(
    '/api/riders/:id/location',
    {
      onRequest: requireRole('rider', 'admin'),
      schema: {
        tags: ['riders'],
        summary: 'Location ping (every ~5 s)',
        description: 'Writes go to Redis only (GEO index + latest fix + presence). Riders silent for 60 s go offline and stop receiving offers.',
        security: bearer,
        params: IdParams,
        body: Ping,
        response: errorResponses(400, 401, 403, 429),
      },
      config: { rateLimit: { bucket: 'location', max: 300, windowSec: 60 } },
    },
    async (req) => {
      const p = principalOf(req);
      const id = req.params.id;
      assertSelfOrAdmin(p, id);
      if (!isUuid(id)) throw notFound('Rider');
      const b = req.body as Record<string, unknown>;
      const lat = typeof b.lat === 'number' ? b.lat : Number(b.latitude);
      const lng = typeof b.lng === 'number' ? b.lng : Number(b.longitude ?? b.lon);
      if (!isLat(lat) || !isLng(lng)) throw badRequest('lat and lng are required', [{ field: 'lat/lng', message: 'numbers within valid ranges' }]);

      const r = await ingestPing(id, {
        lat,
        lng,
        heading: typeof b.heading === 'number' ? b.heading : undefined,
        speed: typeof b.speed === 'number' ? b.speed : undefined,
        recordedAt: parseTs(b.timestamp ?? b.recorded_at ?? b.ts),
      });
      if (r.cameOnline) {
        await markOnline(id);
        await enqueueRiderAvailable(id);
      }
      if (r.accepted) await publishRiderLocation(id, r.location, r.activeOrderIds);
      return {
        ok: true,
        accepted: r.accepted,
        ...(r.reason ? { reason: r.reason } : {}),
        online: true,
        active_orders: r.activeOrderIds.length,
        location: { lat: r.location.lat, lng: r.location.lng, recorded_at: new Date(r.location.ts).toISOString() },
      };
    },
  );

  app.get(
    '/api/riders/:id/offers',
    {
      onRequest: requireRole('rider', 'admin'),
      schema: {
        tags: ['riders'],
        summary: 'Live offers for this rider',
        security: bearer,
        params: IdParams,
        response: { 200: Type.Object({ offers: Type.Array(Type.Ref('Offer')) }), ...errorResponses(401, 403) },
      },
    },
    async (req) => {
      assertSelfOrAdmin(principalOf(req), req.params.id);
      if (!isUuid(req.params.id)) return { offers: [] };
      return { offers: await listPendingOffers(req.params.id) };
    },
  );

  app.post(
    '/api/riders/:id/offers/:offerId/accept',
    {
      onRequest: requireRole('rider', 'admin'),
      schema: {
        tags: ['riders'],
        summary: 'Accept an offer (within 30 s)',
        description:
          'Exactly one accept can win for an order. Accepting after the 30 s window returns 409 OFFER_EXPIRED (the order has moved on); accepting an offer that was withdrawn returns 409 OFFER_NOT_PENDING. Re-accepting an offer you already won returns 200.',
        security: bearer,
        params: RiderOfferParams,
        response: errorResponses(401, 403, 404, 409),
      },
    },
    async (req) => {
      assertSelfOrAdmin(principalOf(req), req.params.id);
      const r = await acceptOffer(req.params.id, req.params.offerId);
      return { offer_id: r.offer.id, order_id: r.order.id, status: 'ACCEPTED', idempotent: r.idempotent, offer: serializeOffer(r.offer), order: serializeOrder(r.order) };
    },
  );

  app.post(
    '/api/riders/:id/offers/:offerId/decline',
    {
      onRequest: requireRole('rider', 'admin'),
      schema: {
        tags: ['riders'],
        summary: 'Decline an offer; it moves to the next rider immediately',
        security: bearer,
        params: RiderOfferParams,
        body: Type.Optional(Type.Object({ reason: Type.Optional(Type.String({ maxLength: 200 })) })),
        response: errorResponses(401, 403, 404, 409),
      },
    },
    async (req) => {
      assertSelfOrAdmin(principalOf(req), req.params.id);
      const offer = await declineOffer(req.params.id, req.params.offerId, req.body?.reason);
      return { offer_id: offer.id, order_id: offer.order_id, status: 'DECLINED' };
    },
  );

  app.get(
    '/api/riders/:id/offers/stream',
    {
      onRequest: requireRole('rider', 'admin'),
      schema: {
        tags: ['riders'],
        summary: 'SSE stream of offers for this rider (events: offer, offer_withdrawn)',
        description: 'EventSource cannot set headers, so pass the JWT as ?access_token=.',
        security: bearer,
        params: IdParams,
      },
      config: { rateLimit: { bucket: 'stream', max: 60, windowSec: 60 } },
    },
    async (req, reply) => {
      assertSelfOrAdmin(principalOf(req), req.params.id);
      const id = req.params.id;
      const stream = openSse(req, reply);
      stream.send('snapshot', { offers: isUuid(id) ? await listPendingOffers(id) : [] });
      const unsub = await hub.subscribe(channels.rider(id), (m) => stream.send(m.event, m.data));
      stream.onClose(() => void unsub());
    },
  );

  app.get(
    '/api/riders/:id',
    { onRequest: requireRole('rider', 'admin'), schema: { tags: ['riders'], summary: 'Rider state: load, presence, location, active orders', security: bearer, params: IdParams } },
    async (req) => {
      assertSelfOrAdmin(principalOf(req), req.params.id);
      if (!isUuid(req.params.id)) throw notFound('Rider');
      const r = await one<{ id: string; name: string; capacity: number; active_orders: number; reserved: number; online: boolean }>(
        pool,
        'SELECT id, name, capacity, active_orders, reserved, online FROM riders WHERE id = $1',
        [req.params.id],
      );
      if (!r) throw notFound('Rider');
      const [loc, seen, orders] = await Promise.all([
        getRiderLocation(r.id),
        redis.zscore(K.seen, r.id),
        many(pool, `SELECT id, status FROM orders WHERE rider_id = $1 AND status IN ('READY', 'PICKED_UP')`, [r.id]),
      ]);
      return { ...r, free_slots: r.capacity - r.active_orders - r.reserved, last_ping_at: seen ? new Date(Number(seen)).toISOString() : null, location: loc, active: orders };
    },
  );

  app.get(
    '/api/riders/nearby',
    {
      onRequest: requireRole('admin', 'restaurant'),
      schema: {
        tags: ['riders'],
        summary: 'Nearest online riders to a point (Redis GEOSEARCH)',
        security: bearer,
        querystring: Type.Object({ lat: Type.Number({ minimum: -90, maximum: 90 }), lng: Type.Number({ minimum: -180, maximum: 180 }), radius_km: Type.Optional(Type.Number({ minimum: 0.1, maximum: 50 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })) }),
      },
    },
    async (req) => {
      const q = req.query;
      const riders = await nearbyRiders({ lat: q.lat, lng: q.lng }, q.radius_km ?? 5, q.limit ?? 20);
      return { riders: riders.map((r) => ({ rider_id: r.riderId, distance_m: r.distanceM, lat: r.lat, lng: r.lng, last_ping_at: new Date(r.lastSeenMs).toISOString() })) };
    },
  );
};
