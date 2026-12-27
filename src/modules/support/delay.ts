import { config } from '../../config.js';
import { isUuid, many, one, pool } from '../../infra/db.js';
import { K, redis } from '../../infra/redis.js';
import { haversineM } from '../../lib/geo.js';
import { type ZoneSurge, getSurge } from '../dispatch/surge.js';
import type { OfferRow, OrderRow } from '../orders/types.js';
import { getRiderLocation } from '../riders/location.js';
import { toContext } from '../tracking/context.js';
import { type Eta, etaFor } from '../tracking/eta.js';

export const DELAY_CODES = {
  PAYMENT_PENDING: 'Payment not yet confirmed by the payment provider',
  PAYMENT_FAILED: 'Payment failed',
  RESTAURANT_ACCEPTANCE_SLOW: 'Restaurant slow to accept the order',
  KITCHEN_DELAY: 'Food took longer than the restaurant’s usual prep time',
  NO_RIDER_AVAILABLE: 'No free rider nearby when the food was ready',
  OFFERS_NOT_ACCEPTED: 'Nearby riders let the delivery offer expire or declined it',
  RIDER_FAR_FROM_RESTAURANT: 'Assigned rider started far from the restaurant',
  RIDER_SLOW_TO_PICKUP: 'Rider is taking longer than expected to reach the restaurant',
  RIDER_GPS_STALE: 'Rider location updates stopped',
  RIDER_STATIONARY: 'Rider has not moved for several minutes',
  BATCHED_DELIVERY: 'Rider is completing another delivery on the same route first',
  HIGH_DEMAND: 'High demand in the area (more orders than free riders)',
  LONG_DISTANCE: 'Long delivery distance',
  UNCLASSIFIED: 'Running late; no single cause stands out',
} as const;
export type DelayCode = keyof typeof DELAY_CODES;

export interface DelayReason {
  code: DelayCode;
  label: string;
  minutes: number;
  evidence: string;
}

export interface DelayDiagnosis {
  order_id: string;
  status: string;
  is_late: boolean;
  late_by_minutes: number;
  promised_at: string;
  expected_delivery_at: string | null;
  primary: DelayReason | null;
  reasons: DelayReason[];
  stage_minutes: { prep: number | null; waiting_for_rider: number | null; rider_to_restaurant: number | null; delivery: number | null };
}

export interface DelayInputs {
  order: OrderRow;
  offers: OfferRow[];
  eta: Eta | null;
  surge: ZoneSurge | null;
  riderLastSeenMs: number | null;
  trail: Array<{ lat: number; lng: number; ts: number }>;
  now: number;
}

const t = (d: Date | null) => (d ? new Date(d).getTime() : null);
const mins = (ms: number) => Math.round((ms / 60_000) * 10) / 10;

/**
 * Deterministic delay classification from the order's own timeline. Every reason carries the
 * evidence it was derived from, so ops (and the support agent) can quote facts, not guesses.
 */
export function classifyDelay(i: DelayInputs): DelayDiagnosis {
  const { order: o, now } = i;
  const reasons: DelayReason[] = [];
  const add = (code: DelayCode, minutes: number, evidence: string) =>
    reasons.push({ code, label: DELAY_CODES[code], minutes: Math.max(0, Math.round(minutes * 10) / 10), evidence });

  const placed = t(o.placed_at)!;
  const paid = t(o.paid_at);
  const accepted = t(o.accepted_at);
  const ready = t(o.ready_at);
  const assigned = t(o.assigned_at);
  const picked = t(o.picked_up_at);
  const delivered = t(o.delivered_at);
  const active = o.status !== 'DELIVERED' && o.status !== 'CANCELLED';

  if (o.payment_status === 'FAILED') add('PAYMENT_FAILED', 0, 'The payment provider reported the payment as failed');
  if (o.status === 'PLACED' && o.payment_status === 'PENDING' && now - placed > 120_000) {
    add('PAYMENT_PENDING', mins(now - placed - 120_000), `Placed ${mins(now - placed)} min ago and no payment confirmation has arrived`);
  }
  if (paid && !accepted && o.status === 'PLACED' && now - paid > 180_000) {
    add('RESTAURANT_ACCEPTANCE_SLOW', mins(now - paid - 180_000), `Paid ${mins(now - paid)} min ago; restaurant has not accepted yet`);
  }
  if (accepted) {
    const prepMs = (ready ?? (o.status === 'ACCEPTED' ? now : accepted)) - accepted;
    const over = prepMs - o.prep_minutes * 60_000;
    if (over > 3 * 60_000) add('KITCHEN_DELAY', mins(over), `Prep has taken ${mins(prepMs)} min against a usual ${o.prep_minutes} min`);
  }

  const lapsed = i.offers.filter((f) => f.status === 'EXPIRED' || f.status === 'DECLINED');
  if (ready) {
    const waitMs = (assigned ?? (o.status === 'READY' ? now : ready)) - ready;
    if (waitMs > 120_000) {
      if (lapsed.length) {
        add('OFFERS_NOT_ACCEPTED', mins(waitMs), `${lapsed.length} rider offer(s) expired or were declined; waited ${mins(waitMs)} min for a rider`);
      } else {
        add('NO_RIDER_AVAILABLE', mins(waitMs), `Food was ready ${mins(waitMs)} min before a rider was found`);
      }
    } else if (lapsed.length >= 2) {
      add('OFFERS_NOT_ACCEPTED', lapsed.length * 0.5, `${lapsed.length} rider offer(s) expired or were declined`);
    }
  }

  const acceptedOffer = i.offers.find((f) => f.status === 'ACCEPTED');
  if (acceptedOffer) {
    if (acceptedOffer.distance_m > 2500) {
      const extra = ((acceptedOffer.distance_m - 1500) * config.eta.roadFactor) / config.eta.defaultSpeedMps / 60;
      add('RIDER_FAR_FROM_RESTAURANT', extra, `Rider was ${(acceptedOffer.distance_m / 1000).toFixed(1)} km from the restaurant when assigned`);
    }
    if (assigned) {
      const toPickupMs = (picked ?? (o.status === 'READY' ? now : assigned)) - assigned;
      const over = toPickupMs - acceptedOffer.pickup_eta_s * 1000 - 5 * 60_000;
      if (over > 0) add('RIDER_SLOW_TO_PICKUP', mins(over), `Rider has taken ${mins(toPickupMs)} min to pick up against an estimate of ${Math.round(acceptedOffer.pickup_eta_s / 60)} min`);
    }
  }

  if (active && o.rider_id && i.riderLastSeenMs != null && now - i.riderLastSeenMs > config.dispatch.riderOfflineSec * 1000) {
    add('RIDER_GPS_STALE', mins(now - i.riderLastSeenMs) - 1, `No rider location update for ${mins(now - i.riderLastSeenMs)} min`);
  }
  if (o.status === 'PICKED_UP' && i.trail.length >= 2) {
    const recent = i.trail.filter((p) => now - p.ts <= 4 * 60_000);
    const span = recent.length ? recent[0].ts - recent[recent.length - 1].ts : 0;
    if (span >= 3 * 60_000 && haversineM(recent[0], recent[recent.length - 1]) < 60) {
      add('RIDER_STATIONARY', mins(span), `Rider has moved under 60 m in the last ${mins(span)} min`);
    }
  }
  if (i.eta?.batched_with.length && active) {
    add('BATCHED_DELIVERY', 0, `Rider is also carrying ${i.eta.batched_with.length} other order(s) on this route`);
  }
  if (i.surge && i.surge.level !== 'NORMAL' && active) {
    add('HIGH_DEMAND', 0, `${i.surge.demand} orders waiting vs ${i.surge.supply} free rider slots in the zone (${i.surge.level})`);
  }
  if (o.distance_m > 7000) add('LONG_DISTANCE', 0, `Delivery distance is ${(o.distance_m / 1000).toFixed(1)} km`);

  const promised = t(o.promised_at)!;
  const expectedAt = delivered ?? (i.eta && active ? now + i.eta.seconds * 1000 : null);
  const lateMs = expectedAt != null ? expectedAt - promised : now - promised;
  const isLate = o.status !== 'CANCELLED' && lateMs > 60_000;

  reasons.sort((a, b) => b.minutes - a.minutes);
  let primary = reasons.find((r) => r.minutes > 0) ?? null;
  if (isLate && !primary) {
    primary = reasons[0] ?? { code: 'UNCLASSIFIED', label: DELAY_CODES.UNCLASSIFIED, minutes: mins(lateMs), evidence: 'Expected delivery is after the promised time' };
  }
  const span = (a: number | null, b: number | null) => (a != null && b != null ? mins(b - a) : null);

  return {
    order_id: o.id,
    status: o.status,
    is_late: isLate,
    late_by_minutes: isLate ? mins(lateMs) : 0,
    promised_at: new Date(promised).toISOString(),
    expected_delivery_at: expectedAt ? new Date(expectedAt).toISOString() : null,
    primary: isLate || (primary && primary.minutes >= 3) ? primary : null,
    reasons,
    stage_minutes: {
      prep: span(accepted, ready),
      waiting_for_rider: span(ready, assigned),
      rider_to_restaurant: span(assigned, picked),
      delivery: span(picked, delivered),
    },
  };
}

export async function diagnoseOrder(order: OrderRow): Promise<DelayDiagnosis> {
  const now = Date.now();
  const [offers, surge, trailRaw, seen] = await Promise.all([
    many<OfferRow>(pool, 'SELECT * FROM offers WHERE order_id = $1 ORDER BY created_at', [order.id]),
    getSurge(order.zone),
    redis.lrange(K.trail(order.id), 0, 80),
    order.rider_id ? redis.zscore(K.seen, order.rider_id) : Promise.resolve(null),
  ]);
  let riderLastSeen = seen == null ? null : Number(seen);
  if (order.rider_id && riderLastSeen == null) riderLastSeen = (await getRiderLocation(order.rider_id))?.ts ?? null;
  const active = order.status !== 'DELIVERED' && order.status !== 'CANCELLED';
  const eta = active ? await etaFor(toContext(order), { persist: false }) : null;
  const trail = trailRaw.map((s) => JSON.parse(s) as { lat: number; lng: number; ts: number });
  return classifyDelay({ order, offers, eta, surge, riderLastSeenMs: riderLastSeen, trail, now });
}

/** Stored on delivery so ops analytics don't need to recompute history. */
export async function recordDelayReasons(orderId: string): Promise<void> {
  if (!isUuid(orderId)) return;
  const order = await one<OrderRow>(pool, 'SELECT * FROM orders WHERE id = $1', [orderId]);
  if (!order) return;
  const d = await diagnoseOrder(order);
  await pool.query('UPDATE orders SET delay_reasons = $2 WHERE id = $1', [
    orderId,
    JSON.stringify({ is_late: d.is_late, late_by_minutes: d.late_by_minutes, primary: d.primary?.code ?? null, reasons: d.reasons.map((r) => r.code), stage_minutes: d.stage_minutes }),
  ]);
}

/** Ops view: every open (or recently delivered) late order with its classified cause, plus totals by cause. */
export async function delayReport(opts: { includeOnTime?: boolean; limit?: number } = {}) {
  const orders = await many<OrderRow>(
    pool,
    `SELECT * FROM orders WHERE status NOT IN ('DELIVERED', 'CANCELLED')
        OR (status = 'DELIVERED' AND delivered_at > now() - interval '2 hours')
      ORDER BY placed_at DESC LIMIT $1`,
    [Math.min(opts.limit ?? 200, 500)],
  );
  const diagnoses = [];
  for (const o of orders) diagnoses.push(await diagnoseOrder(o));
  const late = diagnoses.filter((d) => d.is_late);
  const byReason: Record<string, number> = {};
  for (const d of late) {
    const code = d.primary?.code ?? 'UNCLASSIFIED';
    byReason[code] = (byReason[code] ?? 0) + 1;
  }
  return {
    generated_at: new Date().toISOString(),
    orders_considered: diagnoses.length,
    late_orders: late.length,
    by_primary_reason: Object.entries(byReason)
      .sort((a, b) => b[1] - a[1])
      .map(([code, count]) => ({ code, label: DELAY_CODES[code as DelayCode] ?? code, count })),
    orders: (opts.includeOnTime ? diagnoses : late).map((d) => ({ ...d })),
  };
}
