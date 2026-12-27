import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { type Db, isUuid, many, one, pool, tx } from '../../infra/db.js';
import { channels, publish } from '../../infra/bus.js';
import { enqueueDispatch, enqueueRiderAvailable } from '../../infra/queue.js';
import type { Principal } from '../../lib/auth.js';
import { badRequest, forbidden, notFound, unprocessable } from '../../lib/errors.js';
import { haversineM, zoneOf } from '../../lib/geo.js';
import { getSurge } from '../dispatch/surge.js';
import { syncTrackingContext } from '../tracking/context.js';
import { promisedDeliverySec } from '../tracking/eta.js';
import { normalizeOrderInput, requestHash } from './input.js';
import { deliveryFeeCents, priceItems } from './pricing.js';
import { type ActorRef, type OrderStatus, assertParticipant, checkTransition } from './state-machine.js';
import type { OfferRow, OrderRow } from './types.js';

const MAX_DELIVERY_M = 30_000;

/** Work that must only happen after the transaction commits (cache, pub/sub, queue). */
export interface Effects {
  changed: Array<{ order: OrderRow; from: OrderStatus | null; type: string }>;
  dispatch: Set<string>;
  releasedRiders: Set<string>;
  delivered: Set<string>;
  messages: Array<{ channel: string; event: string; data: unknown }>;
}

export const newEffects = (): Effects => ({
  changed: [],
  dispatch: new Set(),
  releasedRiders: new Set(),
  delivered: new Set(),
  messages: [],
});

export async function runEffects(e: Effects): Promise<void> {
  const latest = new Map<string, OrderRow>();
  for (const c of e.changed) latest.set(c.order.id, c.order);
  await Promise.all([...latest.values()].map((o) => syncTrackingContext(o)));
  for (const { order, from, type } of e.changed) {
    const payload = {
      order_id: order.id,
      status: order.status,
      previous_status: from,
      payment_status: order.payment_status,
      rider_id: order.rider_id,
      dispatch_state: order.dispatch_state,
      at: new Date().toISOString(),
      type,
    };
    await publish(channels.order(order.id), 'status', payload);
    await publish(channels.ops, 'order', payload);
  }
  for (const m of e.messages) await publish(m.channel, m.event, m.data);
  for (const id of e.dispatch) await enqueueDispatch(id, { reason: 'ready' });
  for (const id of e.releasedRiders) await enqueueRiderAvailable(id);
  if (e.delivered.size) {
    const { recordDelayReasons } = await import('../support/delay.js');
    for (const id of e.delivered) await recordDelayReasons(id).catch(() => undefined);
  }
}

export async function lockOrder(c: Db, id: string): Promise<OrderRow> {
  if (!isUuid(id)) throw notFound('Order');
  const o = await one<OrderRow>(c, 'SELECT * FROM orders WHERE id = $1 FOR UPDATE', [id]);
  if (!o) throw notFound('Order');
  return o;
}

export async function logEvent(
  c: Db,
  orderId: string,
  type: string,
  actor: ActorRef | null,
  data: Record<string, unknown> = {},
  from: string | null = null,
  to: string | null = null,
): Promise<void> {
  await c.query(
    `INSERT INTO order_events (order_id, type, from_status, to_status, actor_role, actor_id, data)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [orderId, type, from, to, actor?.role ?? null, actor?.id && isUuid(actor.id) ? actor.id : null, JSON.stringify(data)],
  );
}

/**
 * Applies one state-machine transition inside the caller's transaction (the order row must
 * already be locked). Rider load and offers are adjusted in the same transaction so a
 * cancelled or delivered order frees its rider atomically.
 */
export async function applyTransition(
  c: pg.PoolClient,
  order: OrderRow,
  to: OrderStatus,
  actor: ActorRef,
  effects: Effects,
  reason?: string,
): Promise<{ order: OrderRow; noop: boolean }> {
  assertParticipant(order, actor);
  if (checkTransition(order, to, actor) === 'noop') return { order, noop: true };

  const sets = ['status = $2', 'version = version + 1'];
  const params: unknown[] = [order.id, to];
  switch (to) {
    case 'ACCEPTED':
      sets.push('accepted_at = now()');
      break;
    case 'READY':
      sets.push('ready_at = now()', `dispatch_state = 'SEARCHING'`);
      effects.dispatch.add(order.id);
      break;
    case 'PICKED_UP':
      sets.push('picked_up_at = now()');
      break;
    case 'DELIVERED':
      sets.push('delivered_at = now()');
      await c.query('UPDATE riders SET active_orders = active_orders - 1 WHERE id = $1', [order.rider_id]);
      effects.releasedRiders.add(order.rider_id!);
      effects.delivered.add(order.id);
      break;
    case 'CANCELLED': {
      params.push(reason ?? null, actor.role);
      sets.push(
        'cancelled_at = now()',
        `cancel_reason = $${params.length - 1}`,
        `cancelled_by = $${params.length}`,
        `dispatch_state = 'CANCELLED'`,
        `payment_status = CASE WHEN payment_status = 'PAID' THEN 'REFUNDED' ELSE payment_status END`,
      );
      const pending = await many<{ rider_id: string }>(
        c,
        `UPDATE offers SET status = 'CANCELLED', responded_at = now() WHERE order_id = $1 AND status = 'PENDING' RETURNING rider_id`,
        [order.id],
      );
      for (const p of pending) {
        await c.query('UPDATE riders SET reserved = reserved - 1 WHERE id = $1', [p.rider_id]);
        effects.releasedRiders.add(p.rider_id);
        effects.messages.push({ channel: channels.rider(p.rider_id), event: 'offer_withdrawn', data: { order_id: order.id, reason: 'ORDER_CANCELLED' } });
      }
      if (order.rider_id) {
        await c.query('UPDATE riders SET active_orders = active_orders - 1 WHERE id = $1', [order.rider_id]);
        effects.releasedRiders.add(order.rider_id);
      }
      break;
    }
  }
  const updated = (await one<OrderRow>(c, `UPDATE orders SET ${sets.join(', ')} WHERE id = $1 RETURNING *`, params))!;
  await logEvent(c, order.id, 'STATUS_CHANGED', actor, reason ? { reason } : {}, order.status, to);
  effects.changed.push({ order: updated, from: order.status, type: 'STATUS_CHANGED' });
  return { order: updated, noop: false };
}

export async function transitionOrder(p: Principal, orderId: string, to: OrderStatus, reason?: string) {
  const effects = newEffects();
  const result = await tx(async (c) => {
    const order = await lockOrder(c, orderId);
    return applyTransition(c, order, to, { role: p.role, id: p.id }, effects, reason);
  });
  await runEffects(effects);
  return result;
}

interface CreateResult {
  order: OrderRow;
  replayed: boolean;
}

/**
 * Idempotent creation. The (customer_id, idempotency_key) unique constraint is the guarantee:
 * concurrent retries with the same key block on the index and then read the winner's row.
 * A different body under a reused key is rejected instead of silently returning the old order.
 */
export async function createOrder(p: Principal, idempotencyKey: string | undefined, body: unknown): Promise<CreateResult> {
  const key = idempotencyKey?.trim();
  if (!key) throw badRequest('Idempotency-Key header is required', { header: 'Idempotency-Key' });
  if (key.length > 255) throw badRequest('Idempotency-Key must be at most 255 characters', { header: 'Idempotency-Key' });
  const hash = requestHash(body);

  const replay = async (db: Db): Promise<CreateResult | null> => {
    const existing = await one<OrderRow>(db, 'SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2', [p.id, key]);
    if (!existing) return null;
    if (existing.request_hash !== hash) {
      throw unprocessable('IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different request body', {
        order_id: existing.id,
      });
    }
    return { order: existing, replayed: true };
  };

  const prior = await replay(pool);
  if (prior) return prior;

  const input = normalizeOrderInput(body);
  if (!isUuid(input.restaurantId)) throw unprocessable('UNKNOWN_RESTAURANT', 'restaurant_id does not match any restaurant');
  const restaurant = await one<{ id: string; lat: number; lng: number; prep_minutes: number }>(
    pool,
    'SELECT id, lat, lng, prep_minutes FROM restaurants WHERE id = $1',
    [input.restaurantId],
  );
  if (!restaurant) throw unprocessable('UNKNOWN_RESTAURANT', 'restaurant_id does not match any restaurant');

  let drop = input.drop;
  if (!drop) {
    const home = await one<{ lat: number | null; lng: number | null; address: string | null }>(pool, 'SELECT lat, lng, address FROM customers WHERE id = $1', [p.id]);
    if (home?.lat == null || home.lng == null) {
      throw badRequest('A delivery location is required', [{ field: 'delivery', message: 'provide {lat, lng} (no saved address on file)' }]);
    }
    drop = { lat: home.lat, lng: home.lng, address: home.address ?? undefined };
  }
  const pickup = { lat: restaurant.lat, lng: restaurant.lng };
  const distance = Math.round(haversineM(pickup, drop));
  if (distance > MAX_DELIVERY_M) {
    throw unprocessable('OUT_OF_DELIVERY_RANGE', `Delivery location is ${(distance / 1000).toFixed(1)} km away; the limit is ${MAX_DELIVERY_M / 1000} km`);
  }

  const zone = zoneOf(pickup);
  const surge = await getSurge(zone);
  const items = await priceItems(pool, restaurant.id, input.items, input.totalHintCents);
  const subtotal = items.reduce((s, i) => s + i.line_total_cents, 0);
  const fee = deliveryFeeCents(distance, surge.multiplier);
  const promisedAt = new Date(Date.now() + promisedDeliverySec(restaurant.prep_minutes, distance) * 1000);
  const id = randomUUID();

  const effects = newEffects();
  const created = await tx(async (c) => {
    const row = await one<OrderRow>(
      c,
      `INSERT INTO orders (id, customer_id, restaurant_id, items, subtotal_cents, delivery_fee_cents, surge_multiplier,
                           total_cents, pickup_lat, pickup_lng, drop_lat, drop_lng, drop_address, distance_m, zone,
                           prep_minutes, notes, idempotency_key, request_hash, promised_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
       ON CONFLICT (customer_id, idempotency_key) DO NOTHING
       RETURNING *`,
      [
        id, p.id, restaurant.id, JSON.stringify(items), subtotal, fee, surge.multiplier, subtotal + fee,
        pickup.lat, pickup.lng, drop.lat, drop.lng, drop.address ?? null, distance, zone,
        restaurant.prep_minutes, input.notes ?? null, key, hash, promisedAt,
      ],
    );
    if (!row) return null; // a concurrent request with the same key committed first
    await logEvent(c, row.id, 'ORDER_PLACED', { role: 'customer', id: p.id }, { total_cents: row.total_cents, surge: surge.level }, null, 'PLACED');
    effects.changed.push({ order: row, from: null, type: 'ORDER_PLACED' });
    return row;
  });
  if (!created) {
    const r = await replay(pool);
    if (!r) throw new Error('idempotency conflict without a winning row');
    return r;
  }
  await runEffects(effects);
  return { order: created, replayed: false };
}

/** Loads an order the principal is allowed to see. Riders with a live offer may preview it. */
export async function getVisibleOrder(p: Principal, id: string): Promise<{ order: OrderRow; offer: OfferRow | null }> {
  if (!isUuid(id)) throw notFound('Order');
  const order = await one<OrderRow>(pool, 'SELECT * FROM orders WHERE id = $1', [id]);
  if (!order) throw notFound('Order');
  const offer = await one<OfferRow>(pool, `SELECT * FROM offers WHERE order_id = $1 AND status = 'PENDING'`, [id]);
  try {
    assertParticipant(order, p);
  } catch (err) {
    if (!(p.role === 'rider' && offer?.rider_id === p.id)) throw err;
  }
  return { order, offer };
}

export async function listOrders(p: Principal, q: { status?: string; limit?: number }) {
  const limit = Math.min(Math.max(q.limit ?? 20, 1), 100);
  const where: string[] = [];
  const params: unknown[] = [];
  if (p.role === 'customer') where.push(`customer_id = $${params.push(p.id)}`);
  else if (p.role === 'restaurant') where.push(`restaurant_id = $${params.push(p.id)}`);
  else if (p.role === 'rider') where.push(`rider_id = $${params.push(p.id)}`);
  if (q.status) where.push(`status = $${params.push(q.status.toUpperCase())}`);
  params.push(limit);
  return many<OrderRow>(
    pool,
    `SELECT * FROM orders ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY placed_at DESC LIMIT $${params.length}`,
    params,
  );
}

export function assertCustomer(p: Principal): void {
  if (p.role !== 'customer') throw forbidden('Only customers can place orders', 'ROLE_NOT_ALLOWED', { role: p.role, allowed_roles: ['customer'] });
}
