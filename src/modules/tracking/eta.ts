import { config } from '../../config.js';
import { K, redis } from '../../infra/redis.js';
import { haversineM } from '../../lib/geo.js';
import { type RouteOrder, clampSpeed, planRoute, travelSec } from '../dispatch/routing.js';
import { type RiderLocation, getRiderLocation } from '../riders/location.js';
import { type TrackingContext, getContexts } from './context.js';

export type EtaStage =
  | 'awaiting_payment'
  | 'preparing'
  | 'finding_rider'
  | 'rider_to_restaurant'
  | 'on_the_way'
  | 'delivered'
  | 'cancelled';

export interface Eta {
  seconds: number;
  minutes: number;
  at: string;
  stage: EtaStage;
  promised_at: string;
  late_by_seconds: number;
  distance_remaining_m: number | null;
  rider_distance_m: number | null;
  confidence: 'low' | 'medium' | 'high';
  batched_with: string[];
}

// Before a rider is assigned we don't know who will come; assume a typical approach.
const TYPICAL_APPROACH_SEC = 240;

function toRouteOrder(c: TrackingContext): RouteOrder {
  return { id: c.id, pickedUp: c.status === 'PICKED_UP', pickup: c.pickup, drop: c.drop };
}

/** Pure ETA model. `siblings` are the other orders the same rider is carrying (batching). */
export function computeEta(ctx: TrackingContext, rider: RiderLocation | null, siblings: TrackingContext[], now = Date.now()): Eta {
  const e = config.eta;
  const speed = clampSpeed(rider?.speed);
  const leg = travelSec(ctx.pickup, ctx.drop, speed);
  const deliverLeg = e.pickupHandlingSec + leg + e.dropHandlingSec;
  const prepSec = ctx.prep_minutes * 60;
  let seconds = 0;
  let stage: EtaStage;
  let distance: number | null = null;
  let riderDistance: number | null = null;
  let batchedWith: string[] = [];

  switch (ctx.status) {
    case 'DELIVERED':
      stage = 'delivered';
      break;
    case 'CANCELLED':
      stage = 'cancelled';
      break;
    case 'PLACED':
      stage = 'awaiting_payment';
      seconds = 60 + prepSec + e.dispatchEstimateSec + TYPICAL_APPROACH_SEC + deliverLeg;
      distance = Math.round(haversineM(ctx.pickup, ctx.drop));
      break;
    case 'ACCEPTED': {
      stage = 'preparing';
      const prepLeft = Math.max(0, (ctx.accepted_at ?? now) + prepSec * 1000 - now) / 1000;
      seconds = prepLeft + e.dispatchEstimateSec + TYPICAL_APPROACH_SEC + deliverLeg;
      distance = Math.round(haversineM(ctx.pickup, ctx.drop));
      break;
    }
    case 'READY':
    case 'PICKED_UP': {
      if (!ctx.rider_id) {
        stage = 'finding_rider';
        seconds = e.dispatchEstimateSec + TYPICAL_APPROACH_SEC + deliverLeg;
        distance = Math.round(haversineM(ctx.pickup, ctx.drop));
        break;
      }
      stage = ctx.status === 'READY' ? 'rider_to_restaurant' : 'on_the_way';
      // No ping yet: assume the rider is at the restaurant (pre-pickup) or at the pickup point.
      const start = rider ?? ctx.pickup;
      const others = siblings.filter((s) => s.id !== ctx.id && (s.status === 'READY' || s.status === 'PICKED_UP'));
      const plan = planRoute(start, [toRouteOrder(ctx), ...others.map(toRouteOrder)], speed);
      seconds = plan.dropEta[ctx.id] ?? deliverLeg;
      batchedWith = others.map((o) => o.id);
      riderDistance = rider ? Math.round(haversineM(rider, ctx.status === 'READY' ? ctx.pickup : ctx.drop)) : null;
      distance = Math.round(
        ctx.status === 'READY' ? haversineM(start, ctx.pickup) + haversineM(ctx.pickup, ctx.drop) : haversineM(start, ctx.drop),
      );
      break;
    }
  }

  seconds = Math.max(0, Math.round(seconds));
  const etaAt = now + seconds * 1000;
  const fresh = rider && now - rider.ts < 15_000;
  return {
    seconds,
    minutes: Math.ceil(seconds / 60),
    at: new Date(etaAt).toISOString(),
    stage,
    promised_at: new Date(ctx.promised_at).toISOString(),
    late_by_seconds: stage === 'delivered' || stage === 'cancelled' ? 0 : Math.max(0, Math.round((etaAt - ctx.promised_at) / 1000)),
    distance_remaining_m: distance,
    rider_distance_m: riderDistance,
    confidence: stage === 'on_the_way' && fresh ? 'high' : ctx.rider_id ? 'medium' : 'low',
    batched_with: batchedWith,
  };
}

/**
 * ETA with Redis-backed context, rider position and siblings, smoothed so a single noisy ping
 * can't make the countdown jump around: the new value is blended with where the previous
 * estimate says we should be by now.
 */
export async function etaFor(ctx: TrackingContext, opts: { rider?: RiderLocation | null; persist?: boolean } = {}): Promise<Eta> {
  const now = Date.now();
  let rider: RiderLocation | null = opts.rider ?? null;
  let siblings: TrackingContext[] = [];
  if (ctx.rider_id && (ctx.status === 'READY' || ctx.status === 'PICKED_UP')) {
    const [loc, ids] = await Promise.all([rider ? Promise.resolve(rider) : getRiderLocation(ctx.rider_id), redis.smembers(K.riderOrders(ctx.rider_id))]);
    rider = loc;
    siblings = await getContexts(ids.filter((id) => id !== ctx.id));
  }
  const eta = computeEta(ctx, rider, siblings, now);

  if (eta.stage !== 'delivered' && eta.stage !== 'cancelled') {
    const prevRaw = await redis.get(K.eta(ctx.id));
    if (prevRaw) {
      const prev = JSON.parse(prevRaw) as { seconds: number; computed: number; stage: EtaStage };
      const age = (now - prev.computed) / 1000;
      if (prev.stage === eta.stage && age < 120) {
        const expected = Math.max(0, prev.seconds - age);
        eta.seconds = Math.round(0.6 * eta.seconds + 0.4 * expected);
        eta.minutes = Math.ceil(eta.seconds / 60);
        eta.at = new Date(now + eta.seconds * 1000).toISOString();
        eta.late_by_seconds = Math.max(0, Math.round((now + eta.seconds * 1000 - ctx.promised_at) / 1000));
      }
    }
    if (opts.persist !== false) {
      await redis.set(K.eta(ctx.id), JSON.stringify({ seconds: eta.seconds, computed: now, stage: eta.stage }), 'EX', 3600);
    }
  }
  return eta;
}

/** Promise made to the customer at checkout (used to decide whether an order is late). */
export function promisedDeliverySec(prepMinutes: number, distanceM: number): number {
  const e = config.eta;
  const leg = (distanceM * e.roadFactor) / e.defaultSpeedMps;
  // Slack for payment/acceptance and dispatch, so on-time orders aren't flagged as late.
  return Math.round(prepMinutes * 60 + 120 + e.dispatchEstimateSec + TYPICAL_APPROACH_SEC + e.pickupHandlingSec + leg + e.dropHandlingSec + 300);
}
