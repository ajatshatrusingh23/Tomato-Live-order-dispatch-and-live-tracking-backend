import { K, redis } from '../../infra/redis.js';
import type { LatLng } from '../../lib/geo.js';
import type { OrderRow } from '../orders/types.js';
import type { OrderStatus } from '../orders/state-machine.js';

/**
 * A denormalised snapshot of what tracking and ETA need, cached in Redis on every committed
 * state change. Location pings (the hot path) read this instead of touching Postgres.
 */
export interface TrackingContext {
  id: string;
  status: OrderStatus;
  payment_status: string;
  dispatch_state: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  pickup: LatLng;
  drop: LatLng;
  prep_minutes: number;
  placed_at: number;
  accepted_at: number | null;
  ready_at: number | null;
  assigned_at: number | null;
  picked_up_at: number | null;
  delivered_at: number | null;
  promised_at: number;
}

const ms = (d: Date | null) => (d ? new Date(d).getTime() : null);
const TTL_SEC = 24 * 3600;

export function toContext(o: OrderRow): TrackingContext {
  return {
    id: o.id,
    status: o.status,
    payment_status: o.payment_status,
    dispatch_state: o.dispatch_state,
    customer_id: o.customer_id,
    restaurant_id: o.restaurant_id,
    rider_id: o.rider_id,
    pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
    drop: { lat: o.drop_lat, lng: o.drop_lng },
    prep_minutes: o.prep_minutes,
    placed_at: ms(o.placed_at)!,
    accepted_at: ms(o.accepted_at),
    ready_at: ms(o.ready_at),
    assigned_at: ms(o.assigned_at),
    picked_up_at: ms(o.picked_up_at),
    delivered_at: ms(o.delivered_at),
    promised_at: ms(o.promised_at)!,
  };
}

export async function syncTrackingContext(o: OrderRow): Promise<TrackingContext> {
  const ctx = toContext(o);
  const m = redis.multi().set(K.ctx(o.id), JSON.stringify(ctx), 'EX', TTL_SEC);
  if (o.rider_id) {
    if (o.status === 'READY' || o.status === 'PICKED_UP') m.sadd(K.riderOrders(o.rider_id), o.id);
    else m.srem(K.riderOrders(o.rider_id), o.id);
  }
  await m.exec();
  return ctx;
}

export async function getContexts(ids: string[]): Promise<TrackingContext[]> {
  if (!ids.length) return [];
  const raw = await redis.mget(ids.map(K.ctx));
  return raw.filter((r): r is string => !!r).map((r) => JSON.parse(r) as TrackingContext);
}

export async function getContext(id: string): Promise<TrackingContext | null> {
  const raw = await redis.get(K.ctx(id));
  return raw ? (JSON.parse(raw) as TrackingContext) : null;
}
