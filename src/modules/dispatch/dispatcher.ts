import { config } from '../../config.js';
import { many, one, pool } from '../../infra/db.js';
import { channels, publish } from '../../infra/bus.js';
import { enqueueDispatch } from '../../infra/queue.js';
import { haversineM } from '../../lib/geo.js';
import type { OrderRow } from '../orders/types.js';
import { getRiderLocation } from '../riders/location.js';
import { findCandidates } from './candidates.js';
import { createOffer } from './offers.js';
import { getSurge } from './surge.js';

export type DispatchOutcome =
  | { outcome: 'offered'; offerId: string; riderId: string; attempt: number }
  | { outcome: 'skipped'; reason: string }
  | { outcome: 'no_riders'; retryInMs: number };

const MAX_TRIES_PER_RUN = 8;

/**
 * One dispatch attempt for one order, run by the queue worker (never inside an HTTP request).
 * Idempotent: if the order is no longer READY+unassigned, or already has a live offer, it exits.
 */
export async function dispatchOrder(orderId: string, streak = 0): Promise<DispatchOutcome> {
  const order = await one<OrderRow>(pool, 'SELECT * FROM orders WHERE id = $1', [orderId]);
  if (!order || order.status !== 'READY' || order.rider_id) return { outcome: 'skipped', reason: 'not_dispatchable' };
  const live = await one(pool, `SELECT 1 FROM offers WHERE order_id = $1 AND status = 'PENDING'`, [orderId]);
  if (live) return { outcome: 'skipped', reason: 'offer_pending' };

  const surge = await getSurge(order.zone);
  // Riders who let this order time out or declined it recently are skipped, unless they are the only option.
  const tried = await many<{ rider_id: string }>(
    pool,
    `SELECT DISTINCT rider_id FROM offers
      WHERE order_id = $1 AND status IN ('EXPIRED', 'DECLINED') AND responded_at > now() - make_interval(secs => $2)`,
    [orderId, config.dispatch.declineCooldownSec],
  );
  const exclude = new Set(tried.map((t) => t.rider_id));
  let candidates = await findCandidates(order, { exclude, surge });
  if (!candidates.length && exclude.size) candidates = await findCandidates(order, { exclude: new Set(), surge });

  for (const cand of candidates.slice(0, MAX_TRIES_PER_RUN)) {
    const r = await createOffer(orderId, cand, surge.level);
    if (r.ok) return { outcome: 'offered', offerId: r.offer.id, riderId: cand.riderId, attempt: r.offer.attempt };
    if (r.reason === 'NOT_DISPATCHABLE') return { outcome: 'skipped', reason: 'raced' };
    // RIDER_UNAVAILABLE: another order grabbed their last slot a moment ago; try the next rider.
  }

  const marked = await one<OrderRow>(
    pool,
    `UPDATE orders o SET dispatch_state = 'NO_RIDERS'
      WHERE id = $1 AND status = 'READY' AND rider_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
      RETURNING *`,
    [orderId],
  );
  const retryInMs = Math.min(config.dispatch.retryMaxMs, config.dispatch.retryBaseMs * 2 ** Math.min(streak, 4));
  if (marked) {
    const waitedSec = Math.round((Date.now() - new Date(marked.ready_at ?? Date.now()).getTime()) / 1000);
    // Under surge the longest-waiting orders get first pick of riders as they free up.
    const priority = surge.level === 'NORMAL' ? undefined : Math.max(1, 100_000 - waitedSec);
    await enqueueDispatch(orderId, { delayMs: retryInMs, reason: `retry:${streak + 1}`, priority });
    await publish(channels.order(orderId), 'dispatch', { order_id: orderId, state: 'NO_RIDERS', retry_in_ms: retryInMs, at: new Date().toISOString() });
  }
  return { outcome: 'no_riders', retryInMs };
}

/** A rider just freed a slot (delivered, came online, let an offer lapse): look for waiting orders near them. */
export async function onRiderAvailable(riderId: string): Promise<number> {
  const loc = await getRiderLocation(riderId);
  if (!loc) return 0;
  const waiting = await many<Pick<OrderRow, 'id' | 'pickup_lat' | 'pickup_lng'>>(
    pool,
    `SELECT id, pickup_lat, pickup_lng FROM orders o
      WHERE status = 'READY' AND rider_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
      ORDER BY ready_at LIMIT 300`,
  );
  const maxM = Math.max(...config.dispatch.radiiKm) * 1000;
  const near = waiting.filter((w) => haversineM(loc, { lat: w.pickup_lat, lng: w.pickup_lng }) <= maxM).slice(0, 5);
  for (const w of near) await enqueueDispatch(w.id, { reason: 'rider_available' });
  return near.length;
}

/**
 * Sweeper safety net: any READY, unassigned order with no live offer that has been waiting a
 * few seconds gets another attempt. Covers crashes between commit and enqueue, lost jobs, and
 * Redis restarts, so the queue never has to be the source of truth.
 */
export async function reconcileWaitingOrders(): Promise<number> {
  const stuck = await many<{ id: string }>(
    pool,
    `SELECT id FROM orders o
      WHERE status = 'READY' AND rider_id IS NULL AND ready_at < now() - interval '3 seconds'
        AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
        -- NO_RIDERS orders already have a backoff retry queued; only rescue them if it looks lost.
        AND (dispatch_state <> 'NO_RIDERS' OR updated_at < now() - interval '12 seconds')
      ORDER BY ready_at LIMIT 200`,
  );
  for (const s of stuck) await enqueueDispatch(s.id, { reason: 'reconcile' });
  return stuck.length;
}
