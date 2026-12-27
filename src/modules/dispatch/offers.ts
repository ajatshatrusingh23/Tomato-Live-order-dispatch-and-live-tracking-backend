import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { config } from '../../config.js';
import { isUuid, many, one, pool, tx } from '../../infra/db.js';
import { channels, publish } from '../../infra/bus.js';
import { enqueueDispatch, enqueueRiderAvailable, scheduleOfferTimeout } from '../../infra/queue.js';
import { conflict, notFound } from '../../lib/errors.js';
import { serializeOffer } from '../orders/serialize.js';
import { lockOrder, logEvent } from '../orders/service.js';
import type { OfferRow, OrderRow } from '../orders/types.js';
import { syncTrackingContext } from '../tracking/context.js';
import type { Candidate } from './candidates.js';

/*
 * Concurrency model (the answer to "how do you prevent double assignment?"):
 *
 *   1. Every path that touches an order's dispatch state locks the order row first
 *      (SELECT ... FOR UPDATE), then the offer row, then the rider row. One global lock order
 *      means no deadlocks and serialises all dispatch work for a given order.
 *   2. The database refuses the bad states outright, even if application logic were wrong:
 *        - partial unique index: one PENDING offer per order, one ACCEPTED offer per order
 *        - orders.rider_id is a single column and a trigger forbids changing it once set
 *        - CHECK (active_orders + reserved <= capacity) on riders
 *   3. Rider capacity is reserved when the offer is made (reserved + 1), so a rider can never
 *      hold more live offers + orders than they can carry. Accept converts reserved -> active.
 *   4. Expiry is decided by the database clock inside the same locked transaction, so an accept
 *      that arrives after 30 s loses even if the timeout job hasn't run yet.
 */

type CreateOfferResult = { ok: true; offer: OfferRow; order: OrderRow } | { ok: false; reason: 'NOT_DISPATCHABLE' | 'RIDER_UNAVAILABLE' };

export async function createOffer(orderId: string, cand: Candidate, surgeLevel: string): Promise<CreateOfferResult> {
  let res: CreateOfferResult;
  try {
    res = await tx(async (c): Promise<CreateOfferResult> => {
      const order = await lockOrder(c, orderId);
      if (order.status !== 'READY' || order.rider_id) return { ok: false, reason: 'NOT_DISPATCHABLE' };
      const live = await one(c, `SELECT 1 FROM offers WHERE order_id = $1 AND status = 'PENDING'`, [orderId]);
      if (live) return { ok: false, reason: 'NOT_DISPATCHABLE' };

      const reserved = await one(
        c,
        `UPDATE riders SET reserved = reserved + 1
          WHERE id = $1 AND online AND active_orders + reserved < capacity RETURNING id`,
        [cand.riderId],
      );
      if (!reserved) return { ok: false, reason: 'RIDER_UNAVAILABLE' };

      const offer = (await one<OfferRow>(
        c,
        `INSERT INTO offers (id, order_id, rider_id, attempt, distance_m, pickup_eta_s, batched_with, surge_level, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now() + make_interval(secs => $9))
         RETURNING *`,
        [randomUUID(), orderId, cand.riderId, order.dispatch_attempts + 1, cand.distanceM, cand.pickupEtaSec, cand.batchedWith, surgeLevel, config.dispatch.offerTtlSec],
      ))!;
      const updated = (await one<OrderRow>(
        c,
        `UPDATE orders SET dispatch_state = 'OFFERED', dispatch_attempts = dispatch_attempts + 1 WHERE id = $1 RETURNING *`,
        [orderId],
      ))!;
      await logEvent(c, orderId, 'OFFER_CREATED', { role: 'system' }, {
        offer_id: offer.id,
        rider_id: cand.riderId,
        attempt: offer.attempt,
        distance_m: cand.distanceM,
        cost_s: cand.costSec,
        batched_with: cand.batchedWith,
        surge: surgeLevel,
      });
      return { ok: true, offer, order: updated };
    });
  } catch (err) {
    // Belt and braces: the unique index fired, so someone else already holds the live offer.
    if ((err as { code?: string }).code === '23505') return { ok: false, reason: 'NOT_DISPATCHABLE' };
    throw err;
  }

  if (res.ok) {
    await scheduleOfferTimeout(res.offer.id, new Date(res.offer.expires_at));
    await syncTrackingContext(res.order);
    const o = res.order;
    await publish(channels.rider(cand.riderId), 'offer', {
      ...serializeOffer(res.offer),
      pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
      dropoff: { lat: o.drop_lat, lng: o.drop_lng, address: o.drop_address },
    });
    await publish(channels.order(orderId), 'dispatch', { order_id: orderId, state: 'OFFERED', attempt: res.offer.attempt, at: new Date().toISOString() });
  }
  return res;
}

type LockedOffer = OfferRow & { is_expired: boolean };

async function lockOffer(c: pg.PoolClient, offerId: string): Promise<LockedOffer> {
  return (await one<LockedOffer>(c, 'SELECT *, expires_at <= now() AS is_expired FROM offers WHERE id = $1 FOR UPDATE', [offerId]))!;
}

/** Inside a locked tx: close a PENDING offer, give the rider's slot back, put the order back to searching. */
async function closeOffer(c: pg.PoolClient, offer: OfferRow, status: 'EXPIRED' | 'DECLINED' | 'CANCELLED', why: string) {
  await c.query('UPDATE offers SET status = $2, responded_at = now() WHERE id = $1', [offer.id, status]);
  await c.query('UPDATE riders SET reserved = reserved - 1 WHERE id = $1', [offer.rider_id]);
  const order = await one<OrderRow>(
    c,
    `UPDATE orders SET dispatch_state = 'SEARCHING' WHERE id = $1 AND status = 'READY' AND rider_id IS NULL RETURNING *`,
    [offer.order_id],
  );
  await logEvent(c, offer.order_id, `OFFER_${status}`, { role: status === 'DECLINED' ? 'rider' : 'system', id: offer.rider_id }, {
    offer_id: offer.id,
    rider_id: offer.rider_id,
    reason: why,
  });
  return order;
}

async function afterClose(offer: OfferRow, order: OrderRow | null, status: string, reason: string) {
  await publish(channels.rider(offer.rider_id), 'offer_withdrawn', { offer_id: offer.id, order_id: offer.order_id, status, reason });
  await enqueueRiderAvailable(offer.rider_id);
  if (order) {
    await syncTrackingContext(order);
    await publish(channels.order(order.id), 'dispatch', { order_id: order.id, state: 'SEARCHING', reason, at: new Date().toISOString() });
    await enqueueDispatch(order.id, { reason: `offer_${status.toLowerCase()}` });
  }
}

export type AcceptOutcome = { order: OrderRow; offer: OfferRow; idempotent: boolean };

export async function acceptOffer(riderId: string, offerId: string): Promise<AcceptOutcome> {
  if (!isUuid(offerId)) throw notFound('Offer');
  const pre = await one<{ order_id: string; rider_id: string }>(pool, 'SELECT order_id, rider_id FROM offers WHERE id = $1', [offerId]);
  if (!pre || pre.rider_id !== riderId) throw notFound('Offer');

  type R =
    | { kind: 'accepted' | 'already'; order: OrderRow; offer: OfferRow }
    | { kind: 'expired'; order: OrderRow | null; offer: OfferRow }
    | { kind: 'gone'; offer: OfferRow };

  const r = await tx(async (c): Promise<R> => {
    const order = await lockOrder(c, pre.order_id);
    const offer = await lockOffer(c, offerId);
    if (offer.status === 'ACCEPTED') return { kind: 'already', order, offer };
    if (offer.status !== 'PENDING') return { kind: 'gone', offer };
    if (offer.is_expired) {
      const reopened = await closeOffer(c, offer, 'EXPIRED', 'ACCEPTED_AFTER_TIMEOUT');
      return { kind: 'expired', order: reopened, offer };
    }
    if (order.status !== 'READY' || order.rider_id) {
      // Unreachable while the invariants hold (one live offer per order); handled defensively.
      await closeOffer(c, offer, 'CANCELLED', 'ORDER_NOT_DISPATCHABLE');
      return { kind: 'gone', offer: { ...offer, status: 'CANCELLED' } };
    }
    await c.query('UPDATE riders SET reserved = reserved - 1, active_orders = active_orders + 1 WHERE id = $1', [riderId]);
    const assigned = (await one<OrderRow>(
      c,
      `UPDATE orders SET rider_id = $2, assigned_at = now(), dispatch_state = 'ASSIGNED', version = version + 1
        WHERE id = $1 AND rider_id IS NULL RETURNING *`,
      [order.id, riderId],
    ))!;
    const accepted = (await one<OfferRow>(c, `UPDATE offers SET status = 'ACCEPTED', responded_at = now() WHERE id = $1 RETURNING *`, [offerId]))!;
    await logEvent(c, order.id, 'RIDER_ASSIGNED', { role: 'rider', id: riderId }, { offer_id: offerId, attempt: offer.attempt });
    return { kind: 'accepted', order: assigned, offer: accepted };
  });

  if (r.kind === 'expired') {
    await afterClose(r.offer, r.order, 'EXPIRED', 'ACCEPTED_AFTER_TIMEOUT');
    throw conflict('OFFER_EXPIRED', `Offer expired after ${config.dispatch.offerTtlSec}s; the order has moved to the next rider`, {
      offer_id: offerId,
      order_id: pre.order_id,
      expired_at: new Date(r.offer.expires_at).toISOString(),
    });
  }
  if (r.kind === 'gone') {
    throw conflict('OFFER_NOT_PENDING', `Offer is ${r.offer.status.toLowerCase()} and can no longer be accepted`, {
      offer_id: offerId,
      order_id: pre.order_id,
      offer_status: r.offer.status,
    });
  }
  if (r.kind === 'accepted') {
    await syncTrackingContext(r.order);
    const payload = {
      order_id: r.order.id,
      status: r.order.status,
      rider_id: riderId,
      dispatch_state: 'ASSIGNED',
      at: new Date().toISOString(),
      type: 'RIDER_ASSIGNED',
    };
    await publish(channels.order(r.order.id), 'assigned', payload);
    await publish(channels.ops, 'order', payload);
  }
  return { order: r.order, offer: r.offer, idempotent: r.kind === 'already' };
}

export async function declineOffer(riderId: string, offerId: string, reason?: string): Promise<OfferRow> {
  if (!isUuid(offerId)) throw notFound('Offer');
  const pre = await one<{ order_id: string; rider_id: string }>(pool, 'SELECT order_id, rider_id FROM offers WHERE id = $1', [offerId]);
  if (!pre || pre.rider_id !== riderId) throw notFound('Offer');
  const r = await tx(async (c) => {
    await lockOrder(c, pre.order_id);
    const offer = await lockOffer(c, offerId);
    if (offer.status === 'DECLINED') return { offer, order: null, changed: false };
    if (offer.status !== 'PENDING') {
      throw conflict('OFFER_NOT_PENDING', `Offer is ${offer.status.toLowerCase()} and can no longer be declined`, { offer_status: offer.status });
    }
    const order = await closeOffer(c, offer, 'DECLINED', reason ?? 'RIDER_DECLINED');
    return { offer: { ...offer, status: 'DECLINED' as const }, order, changed: true };
  });
  if (r.changed) await afterClose(r.offer, r.order, 'DECLINED', reason ?? 'RIDER_DECLINED');
  return r.offer;
}

/**
 * Closes a PENDING offer. With `force` (rider went offline) it ignores the clock; otherwise it only
 * expires offers whose window has really passed and reports 'early' so the job can retry.
 */
export async function expireOffer(offerId: string, reason = 'TIMEOUT', force = false): Promise<'expired' | 'noop' | 'early'> {
  const pre = await one<{ order_id: string }>(pool, 'SELECT order_id FROM offers WHERE id = $1', [offerId]);
  if (!pre) return 'noop';
  const r = await tx(async (c) => {
    await lockOrder(c, pre.order_id);
    const offer = await lockOffer(c, offerId);
    if (offer.status !== 'PENDING') return { outcome: 'noop' as const };
    if (!force && !offer.is_expired) return { outcome: 'early' as const };
    const order = await closeOffer(c, offer, 'EXPIRED', reason);
    return { outcome: 'expired' as const, offer, order };
  });
  if (r.outcome === 'expired') await afterClose(r.offer, r.order, 'EXPIRED', reason);
  return r.outcome;
}

/** Safety net for lost timeout jobs: anything PENDING more than 2 s past its window. */
export async function expireStaleOffers(): Promise<number> {
  const stale = await many<{ id: string }>(
    pool,
    `SELECT id FROM offers WHERE status = 'PENDING' AND expires_at < now() - interval '2 seconds' ORDER BY expires_at LIMIT 200`,
  );
  let n = 0;
  for (const s of stale) if ((await expireOffer(s.id, 'TIMEOUT')) === 'expired') n++;
  return n;
}

export async function expireOffersForRiders(riderIds: string[], reason: string): Promise<number> {
  if (!riderIds.length) return 0;
  const rows = await many<{ id: string }>(pool, `SELECT id FROM offers WHERE status = 'PENDING' AND rider_id = ANY($1::uuid[])`, [riderIds]);
  let n = 0;
  for (const r of rows) if ((await expireOffer(r.id, reason, true)) === 'expired') n++;
  return n;
}

export async function listPendingOffers(riderId: string) {
  const rows = await many<OfferRow & Pick<OrderRow, 'pickup_lat' | 'pickup_lng' | 'drop_lat' | 'drop_lng' | 'drop_address' | 'total_cents' | 'delivery_fee_cents' | 'restaurant_id'>>(
    pool,
    `SELECT f.*, o.pickup_lat, o.pickup_lng, o.drop_lat, o.drop_lng, o.drop_address, o.total_cents, o.delivery_fee_cents, o.restaurant_id
       FROM offers f JOIN orders o ON o.id = f.order_id
      WHERE f.rider_id = $1 AND f.status = 'PENDING' AND f.expires_at > now()
      ORDER BY f.created_at`,
    [riderId],
  );
  return rows.map((r) => ({
    ...serializeOffer(r),
    restaurant_id: r.restaurant_id,
    pickup: { lat: r.pickup_lat, lng: r.pickup_lng },
    dropoff: { lat: r.drop_lat, lng: r.drop_lng, address: r.drop_address },
    earnings: Math.round(r.delivery_fee_cents * 0.8) / 100,
  }));
}

