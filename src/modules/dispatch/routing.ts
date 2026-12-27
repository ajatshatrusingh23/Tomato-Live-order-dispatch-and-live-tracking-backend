import { config } from '../../config.js';
import { type LatLng, haversineM } from '../../lib/geo.js';

/**
 * Pure route planning shared by dispatch (batching) and ETA. A rider carrying up to a few
 * orders has at most ~6 stops, so we can afford to enumerate every stop order that keeps
 * each pickup before its drop and take the one with the lowest total customer wait.
 */
export interface RouteOrder {
  id: string;
  pickedUp: boolean;
  pickup: LatLng;
  drop: LatLng;
}

export interface Stop {
  type: 'pickup' | 'drop';
  orderId: string;
  at: LatLng;
}

export interface RoutePlan {
  stops: Array<Stop & { etaSec: number }>;
  totalSec: number;
  dropEta: Record<string, number>;
  pickupEta: Record<string, number>;
}

export function clampSpeed(speedMps: number | null | undefined): number {
  const { defaultSpeedMps, minSpeedMps, maxSpeedMps } = config.eta;
  if (!speedMps || !Number.isFinite(speedMps)) return defaultSpeedMps;
  return Math.min(maxSpeedMps, Math.max(minSpeedMps, speedMps));
}

export function travelSec(a: LatLng, b: LatLng, speedMps: number): number {
  return (haversineM(a, b) * config.eta.roadFactor) / speedMps;
}

function evaluate(start: LatLng, seq: Stop[], speed: number): RoutePlan {
  let t = 0;
  let pos = start;
  const stops: RoutePlan['stops'] = [];
  const dropEta: Record<string, number> = {};
  const pickupEta: Record<string, number> = {};
  for (const s of seq) {
    t += travelSec(pos, s.at, speed);
    if (s.type === 'pickup') {
      pickupEta[s.orderId] = t;
      t += config.eta.pickupHandlingSec;
    } else {
      t += config.eta.dropHandlingSec;
      dropEta[s.orderId] = t;
    }
    stops.push({ ...s, etaSec: Math.round(t) });
    pos = s.at;
  }
  return { stops, totalSec: t, dropEta, pickupEta };
}

const score = (p: RoutePlan) => Object.values(p.dropEta).reduce((a, b) => a + b, 0) + p.totalSec * 0.01;

export function planRoute(start: LatLng, orders: RouteOrder[], speedMps: number): RoutePlan {
  const speed = clampSpeed(speedMps);
  const all: Stop[] = [];
  for (const o of orders) {
    if (!o.pickedUp) all.push({ type: 'pickup', orderId: o.id, at: o.pickup });
    all.push({ type: 'drop', orderId: o.id, at: o.drop });
  }
  if (all.length === 0) return { stops: [], totalSec: 0, dropEta: {}, pickupEta: {} };

  if (all.length > 6) return evaluate(start, greedy(start, all, orders), speed);

  let best: RoutePlan | null = null;
  const pickedUp = new Set(orders.filter((o) => o.pickedUp).map((o) => o.id));
  const used = new Array<boolean>(all.length).fill(false);
  const seq: Stop[] = [];
  const visit = () => {
    if (seq.length === all.length) {
      const plan = evaluate(start, seq, speed);
      if (!best || score(plan) < score(best)) best = plan;
      return;
    }
    for (let i = 0; i < all.length; i++) {
      if (used[i]) continue;
      const s = all[i];
      if (s.type === 'drop' && !pickedUp.has(s.orderId)) continue;
      used[i] = true;
      seq.push(s);
      const added = s.type === 'pickup';
      if (added) pickedUp.add(s.orderId);
      visit();
      if (added) pickedUp.delete(s.orderId);
      seq.pop();
      used[i] = false;
    }
  };
  visit();
  return best!;
}

function greedy(start: LatLng, all: Stop[], orders: RouteOrder[]): Stop[] {
  const pickedUp = new Set(orders.filter((o) => o.pickedUp).map((o) => o.id));
  const left = [...all];
  const out: Stop[] = [];
  let pos = start;
  while (left.length) {
    let bi = -1;
    let bd = Infinity;
    left.forEach((s, i) => {
      if (s.type === 'drop' && !pickedUp.has(s.orderId)) return;
      const d = haversineM(pos, s.at);
      if (d < bd) [bd, bi] = [d, i];
    });
    const [s] = left.splice(bi, 1);
    if (s.type === 'pickup') pickedUp.add(s.orderId);
    out.push(s);
    pos = s.at;
  }
  return out;
}

export interface Insertion {
  feasible: boolean;
  /** Seconds until the new order is delivered plus the extra wait imposed on orders already on board. */
  costSec: number;
  newDropSec: number;
  pickupEtaSec: number;
  detoursSec: Record<string, number>;
}

/**
 * Cheapest-insertion test used for batching: what does adding `incoming` to this rider's
 * current route cost, and does it delay any order they already carry by more than maxDetourSec?
 */
export function insertionCost(start: LatLng, existing: RouteOrder[], incoming: RouteOrder, speedMps: number, maxDetourSec: number): Insertion {
  const after = planRoute(start, [...existing, incoming], speedMps);
  const detoursSec: Record<string, number> = {};
  let feasible = true;
  let penalty = 0;
  if (existing.length) {
    const before = planRoute(start, existing, speedMps);
    for (const o of existing) {
      const d = Math.round(after.dropEta[o.id] - before.dropEta[o.id]);
      detoursSec[o.id] = d;
      penalty += Math.max(0, d);
      if (d > maxDetourSec) feasible = false;
    }
  }
  const newDropSec = after.dropEta[incoming.id];
  if (existing.length) {
    // "On one route" cuts both ways: the new order must not be dragged far off its own path either.
    const solo = planRoute(start, [incoming], speedMps).dropEta[incoming.id];
    const d = Math.round(newDropSec - solo);
    detoursSec[incoming.id] = d;
    if (d > maxDetourSec) feasible = false;
  }
  return {
    feasible,
    costSec: Math.round(newDropSec + penalty),
    newDropSec: Math.round(newDropSec),
    pickupEtaSec: Math.round(after.pickupEta[incoming.id] ?? 0),
    detoursSec,
  };
}
