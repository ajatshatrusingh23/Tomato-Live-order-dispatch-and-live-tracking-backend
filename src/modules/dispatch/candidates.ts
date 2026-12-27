import { config } from '../../config.js';
import { many, pool } from '../../infra/db.js';
import { K, redis } from '../../infra/redis.js';
import type { OrderRow } from '../orders/types.js';
import { getRiderLocations, nearbyRiders } from '../riders/location.js';
import { getContexts } from '../tracking/context.js';
import { type RouteOrder, insertionCost } from './routing.js';
import type { ZoneSurge } from './surge.js';

export interface Candidate {
  riderId: string;
  distanceM: number;
  pickupEtaSec: number;
  costSec: number;
  batchedWith: string[];
  activeOrders: number;
}

interface RiderLoad {
  id: string;
  capacity: number;
  active_orders: number;
  reserved: number;
}

/**
 * Nearest available riders for an order, best first.
 *
 * Search widens through the configured radii (3 -> 6 -> 10 km) until someone with spare capacity
 * is found. Each rider is scored by cheapest insertion into their current route: idle riders cost
 * "time until this order is delivered"; riders already carrying an order are only eligible if the
 * new order fits their route without delaying the existing one by more than the detour cap
 * (this is how two orders get batched onto one rider). Under surge we start wider and allow more
 * detour, trading a little per-order speed for throughput.
 */
export async function findCandidates(order: OrderRow, opts: { exclude: Set<string>; surge: ZoneSurge }): Promise<Candidate[]> {
  const d = config.dispatch;
  const pickup = { lat: order.pickup_lat, lng: order.pickup_lng };
  const incoming: RouteOrder = { id: order.id, pickedUp: false, pickup, drop: { lat: order.drop_lat, lng: order.drop_lng } };
  const radii = opts.surge.level === 'SURGE' && d.radiiKm.length > 1 ? d.radiiKm.slice(1) : d.radiiKm;
  const maxDetour = opts.surge.level === 'NORMAL' ? d.maxDetourSec : d.maxDetourSec * 1.5;

  for (const radius of radii) {
    const near = (await nearbyRiders(pickup, radius, d.maxCandidates * 2)).filter((n) => !opts.exclude.has(n.riderId));
    if (!near.length) continue;
    const loads = await many<RiderLoad>(
      pool,
      `SELECT id, capacity, active_orders, reserved FROM riders
        WHERE id = ANY($1::uuid[]) AND online AND active_orders + reserved < capacity`,
      [near.map((n) => n.riderId)],
    );
    if (!loads.length) continue;
    const loadById = new Map(loads.map((l) => [l.id, l]));
    const eligible = near.filter((n) => loadById.has(n.riderId));
    const locs = await getRiderLocations(eligible.map((e) => e.riderId));

    const busy = eligible.filter((e) => loadById.get(e.riderId)!.active_orders > 0);
    const carried = new Map<string, RouteOrder[]>();
    if (busy.length) {
      const p = redis.pipeline();
      for (const b of busy) p.smembers(K.riderOrders(b.riderId));
      const sets = ((await p.exec()) ?? []).map(([, v]) => (v as string[]) ?? []);
      const ctxs = await getContexts(sets.flat());
      const byId = new Map(ctxs.map((c) => [c.id, c]));
      busy.forEach((b, i) => {
        carried.set(
          b.riderId,
          sets[i]
            .map((id) => byId.get(id))
            .filter((c) => !!c && (c.status === 'READY' || c.status === 'PICKED_UP'))
            .map((c) => ({ id: c!.id, pickedUp: c!.status === 'PICKED_UP', pickup: c!.pickup, drop: c!.drop })),
        );
      });
    }

    const out: Candidate[] = [];
    for (const n of eligible) {
      const load = loadById.get(n.riderId)!;
      const existing = carried.get(n.riderId) ?? [];
      if (existing.length && !d.batching) continue;
      const loc = locs.get(n.riderId);
      const ins = insertionCost({ lat: n.lat, lng: n.lng }, existing, incoming, loc?.speed ?? 0, maxDetour);
      if (!ins.feasible) continue;
      // A rider with an unanswered offer elsewhere may take that one first; nudge them down.
      const pendingPenalty = load.reserved > 0 ? 60 : 0;
      out.push({
        riderId: n.riderId,
        distanceM: n.distanceM,
        pickupEtaSec: ins.pickupEtaSec,
        costSec: ins.costSec + pendingPenalty,
        batchedWith: existing.map((e) => e.id),
        activeOrders: load.active_orders,
      });
    }
    if (out.length) return out.sort((a, b) => a.costSec - b.costSec || a.distanceM - b.distanceM).slice(0, d.maxCandidates);
  }
  return [];
}
