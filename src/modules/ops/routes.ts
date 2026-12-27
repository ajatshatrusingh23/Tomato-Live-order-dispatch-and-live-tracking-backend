import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { Type } from 'typebox';
import { config } from '../../config.js';
import { many, one, pool } from '../../infra/db.js';
import { channels, hub } from '../../infra/bus.js';
import { getQueue } from '../../infra/queue.js';
import { K, redis } from '../../infra/redis.js';
import { requireRole } from '../../lib/auth.js';
import { bearer } from '../../lib/schemas.js';
import { openSse } from '../../lib/sse.js';
import { allSurge } from '../dispatch/surge.js';
import { delayReport } from '../support/delay.js';

/**
 * Invariant audit used by the race tests, the simulator and the walkthrough. Every check should
 * return zero rows; the constraints make most of them impossible, this proves it on live data.
 */
export async function integrityReport() {
  const checks: Array<{ name: string; description: string; sql: string }> = [
    {
      name: 'orders_with_multiple_accepted_offers',
      description: 'An order accepted by more than one rider (double assignment)',
      sql: `SELECT order_id, count(*)::int AS n FROM offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING count(*) > 1`,
    },
    {
      name: 'orders_with_multiple_pending_offers',
      description: 'An order offered to two riders at the same time',
      sql: `SELECT order_id, count(*)::int AS n FROM offers WHERE status = 'PENDING' GROUP BY order_id HAVING count(*) > 1`,
    },
    {
      name: 'rider_mismatch',
      description: "Order's rider differs from the rider whose offer was accepted",
      sql: `SELECT o.id, o.rider_id, f.rider_id AS offer_rider FROM orders o JOIN offers f ON f.order_id = o.id AND f.status = 'ACCEPTED' WHERE o.rider_id IS DISTINCT FROM f.rider_id`,
    },
    {
      name: 'assigned_without_accepted_offer',
      description: 'Order has a rider but no accepted offer',
      sql: `SELECT o.id FROM orders o WHERE o.rider_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'ACCEPTED')`,
    },
    {
      name: 'rider_active_count_drift',
      description: "Rider's active_orders counter differs from their actual open orders",
      sql: `SELECT r.id, r.active_orders, count(o.id)::int AS actual FROM riders r
              LEFT JOIN orders o ON o.rider_id = r.id AND o.status IN ('READY', 'PICKED_UP')
             GROUP BY r.id HAVING r.active_orders <> count(o.id)`,
    },
    {
      name: 'rider_reserved_count_drift',
      description: "Rider's reserved counter differs from their pending offers",
      sql: `SELECT r.id, r.reserved, count(f.id)::int AS actual FROM riders r
              LEFT JOIN offers f ON f.rider_id = r.id AND f.status = 'PENDING'
             GROUP BY r.id HAVING r.reserved <> count(f.id)`,
    },
    {
      name: 'rider_over_capacity_now',
      description: 'Rider currently holding more orders + offers than capacity',
      sql: `SELECT id, capacity, active_orders, reserved FROM riders WHERE active_orders + reserved > capacity`,
    },
    {
      name: 'rider_over_capacity_ever',
      description: 'Peak concurrent orders per rider over all history exceeded capacity',
      sql: `WITH ev AS (
              SELECT rider_id, assigned_at AS t, 1 AS d FROM orders WHERE rider_id IS NOT NULL
              UNION ALL
              SELECT rider_id, coalesce(delivered_at, cancelled_at), -1 FROM orders
               WHERE rider_id IS NOT NULL AND coalesce(delivered_at, cancelled_at) IS NOT NULL
            ), running AS (
              SELECT rider_id, sum(d) OVER (PARTITION BY rider_id ORDER BY t, d ROWS UNBOUNDED PRECEDING) AS load FROM ev
            )
            SELECT r.id, r.capacity, max(x.load)::int AS peak FROM running x JOIN riders r ON r.id = x.rider_id
             GROUP BY r.id, r.capacity HAVING max(x.load) > r.capacity`,
    },
    {
      name: 'picked_up_without_rider',
      description: 'Order past READY with no rider',
      sql: `SELECT id, status FROM orders WHERE status IN ('PICKED_UP', 'DELIVERED') AND rider_id IS NULL`,
    },
    {
      name: 'accepted_without_payment',
      description: 'Order accepted/progressed without a successful payment',
      sql: `SELECT id, status, payment_status FROM orders WHERE status NOT IN ('PLACED', 'CANCELLED') AND payment_status NOT IN ('PAID', 'REFUNDED')`,
    },
    {
      name: 'duplicate_idempotency_keys',
      description: 'Two orders created from one Idempotency-Key',
      sql: `SELECT customer_id, idempotency_key, count(*)::int AS n FROM orders GROUP BY customer_id, idempotency_key HAVING count(*) > 1`,
    },
  ];
  const results = [];
  for (const c of checks) {
    const rows = await many(pool, `${c.sql} LIMIT 20`);
    results.push({ name: c.name, description: c.description, violations: rows.length, sample: rows.slice(0, 5) });
  }
  const totals = await one<{ orders: number; assigned: number; offers: number; accepted: number; expired: number; declined: number }>(
    pool,
    `SELECT (SELECT count(*) FROM orders)::int AS orders,
            (SELECT count(*) FROM orders WHERE rider_id IS NOT NULL)::int AS assigned,
            (SELECT count(*) FROM offers)::int AS offers,
            (SELECT count(*) FROM offers WHERE status = 'ACCEPTED')::int AS accepted,
            (SELECT count(*) FROM offers WHERE status = 'EXPIRED')::int AS expired,
            (SELECT count(*) FROM offers WHERE status = 'DECLINED')::int AS declined`,
  );
  return { ok: results.every((r) => r.violations === 0), checked_at: new Date().toISOString(), totals, checks: results };
}

export async function metrics() {
  const cutoff = Date.now() - config.dispatch.riderOfflineSec * 1000;
  const [byStatus, latency, riders, online, pings, queue] = await Promise.all([
    many<{ status: string; n: number }>(pool, 'SELECT status, count(*)::int AS n FROM orders GROUP BY status'),
    one<Record<string, number | null>>(
      pool,
      `SELECT
         percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM f.created_at - o.ready_at)) AS ready_to_first_offer_p50_s,
         percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM f.created_at - o.ready_at)) AS ready_to_first_offer_p95_s,
         (SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM assigned_at - ready_at)) FROM orders WHERE assigned_at IS NOT NULL) AS ready_to_assigned_p50_s,
         (SELECT percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM assigned_at - ready_at)) FROM orders WHERE assigned_at IS NOT NULL) AS ready_to_assigned_p95_s
       FROM offers f JOIN orders o ON o.id = f.order_id WHERE f.attempt = 1`,
    ),
    one<{ total: number; busy: number; full: number }>(
      pool,
      'SELECT count(*)::int AS total, count(*) FILTER (WHERE active_orders > 0)::int AS busy, count(*) FILTER (WHERE active_orders + reserved >= capacity)::int AS full FROM riders',
    ),
    redis.zcount(K.seen, cutoff, '+inf'),
    redis.hget(K.stats, 'pings'),
    getQueue().getJobCounts('waiting', 'active', 'delayed', 'failed', 'prioritized'),
  ]);
  const round = (v: number | null | undefined) => (v == null ? null : Math.round(Number(v) * 1000) / 1000);
  return {
    orders_by_status: Object.fromEntries(byStatus.map((r) => [r.status, r.n])),
    dispatch_latency_seconds: Object.fromEntries(Object.entries(latency ?? {}).map(([k, v]) => [k, round(v)])),
    riders: { ...riders, online },
    location_pings_total: Number(pings ?? 0),
    queue,
    realtime_local_channels: hub.localSubscriptions,
  };
}

export const opsRoutes: FastifyPluginAsyncTypebox = async (app) => {
  const admin = { onRequest: requireRole('admin') };

  app.get('/api/ops/integrity', { ...admin, schema: { tags: ['ops'], summary: 'Invariant audit: double assignment, capacity, payment, idempotency', security: bearer } }, () => integrityReport());
  app.get('/api/ops/metrics', { ...admin, schema: { tags: ['ops'], summary: 'Dispatch latency, rider utilisation, queue depth', security: bearer } }, () => metrics());
  app.get('/api/ops/surge', { ...admin, schema: { tags: ['ops'], summary: 'Demand vs supply per zone', security: bearer } }, async () => ({ zones: await allSurge() }));
  app.get(
    '/api/ops/delays',
    {
      ...admin,
      schema: {
        tags: ['ops'],
        summary: 'Late orders with classified delay reasons',
        security: bearer,
        querystring: Type.Object({ include_on_time: Type.Optional(Type.Boolean()), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })) }),
      },
    },
    (req) => delayReport({ includeOnTime: req.query.include_on_time, limit: req.query.limit }),
  );

  app.get(
    '/api/ops/live',
    { ...admin, schema: { tags: ['ops'], summary: 'SSE: rider positions every 2 s plus order events (powers the live map at /)', security: bearer }, config: { rateLimit: false } },
    async (req, reply) => {
      const stream = openSse(req, reply);
      const push = async () => {
        const cutoff = Date.now() - config.dispatch.riderOfflineSec * 1000;
        const ids = await redis.zrangebyscore(K.seen, cutoff, '+inf', 'LIMIT', 0, 2000);
        const pos = ids.length ? await redis.geopos(K.geo, ...ids) : [];
        const loads = ids.length
          ? await many<{ id: string; active_orders: number; capacity: number }>(pool, 'SELECT id, active_orders, capacity FROM riders WHERE id = ANY($1::uuid[])', [ids])
          : [];
        const load = new Map(loads.map((l) => [l.id, l]));
        const orders = await many(
          pool,
          `SELECT id, status, rider_id, pickup_lat, pickup_lng, drop_lat, drop_lng FROM orders
            WHERE status NOT IN ('DELIVERED', 'CANCELLED') ORDER BY placed_at DESC LIMIT 1000`,
        );
        stream.send('riders', {
          at: new Date().toISOString(),
          riders: ids.flatMap((id, i) => (pos[i] ? [{ id, lng: Number(pos[i]![0]), lat: Number(pos[i]![1]), load: load.get(id)?.active_orders ?? 0, capacity: load.get(id)?.capacity ?? 0 }] : [])),
          orders,
        });
      };
      await push();
      const timer = setInterval(() => void push().catch(() => undefined), 2000);
      const unsub = await hub.subscribe(channels.ops, (m) => stream.send(m.event, m.data));
      stream.onClose(() => {
        clearInterval(timer);
        void unsub();
      });
    },
  );
};
