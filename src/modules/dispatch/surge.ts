import { many, pool } from '../../infra/db.js';
import { K, redis } from '../../infra/redis.js';
import { zoneOf } from '../../lib/geo.js';

export type SurgeLevel = 'NORMAL' | 'BUSY' | 'SURGE';

export interface ZoneSurge {
  zone: string;
  demand: number; // orders that will need a rider soon (ACCEPTED or READY, unassigned)
  supply: number; // free rider slots online in the zone
  ratio: number;
  level: SurgeLevel;
  multiplier: number; // applied to delivery fees on new orders
  computed_at: string;
}

export function classifySurge(demand: number, supply: number): Pick<ZoneSurge, 'ratio' | 'level' | 'multiplier'> {
  const ratio = demand / Math.max(1, supply);
  const r = Math.round(ratio * 100) / 100;
  if (demand >= 3 && ratio >= 1.5) return { ratio: r, level: 'SURGE', multiplier: 1.5 };
  if (demand >= 2 && ratio >= 0.8) return { ratio: r, level: 'BUSY', multiplier: 1.2 };
  return { ratio: r, level: 'NORMAL', multiplier: 1 };
}

/**
 * Demand/supply per ~5 km zone, recomputed every few seconds by the leader. Surge changes
 * dispatch behaviour (wider first radius, more permissive batching, oldest orders first) and
 * the delivery fee on new orders.
 */
export async function computeSurge(): Promise<ZoneSurge[]> {
  const demandRows = await many<{ zone: string; n: number }>(
    pool,
    `SELECT zone, count(*)::int AS n FROM orders
      WHERE status IN ('ACCEPTED', 'READY') AND rider_id IS NULL GROUP BY zone`,
  );
  const free = await many<{ id: string; free: number }>(
    pool,
    'SELECT id, capacity - active_orders - reserved AS free FROM riders WHERE online AND active_orders + reserved < capacity',
  );
  const supply = new Map<string, number>();
  for (let i = 0; i < free.length; i += 500) {
    const chunk = free.slice(i, i + 500);
    const pos = await redis.geopos(K.geo, ...chunk.map((r) => r.id));
    pos.forEach((p, j) => {
      if (!p) return;
      const z = zoneOf({ lng: Number(p[0]), lat: Number(p[1]) });
      supply.set(z, (supply.get(z) ?? 0) + chunk[j].free);
    });
  }
  const zones = new Set([...demandRows.map((d) => d.zone), ...supply.keys()]);
  const now = new Date().toISOString();
  const demand = new Map(demandRows.map((d) => [d.zone, d.n]));
  const out: ZoneSurge[] = [...zones].map((zone) => {
    const d = demand.get(zone) ?? 0;
    const s = supply.get(zone) ?? 0;
    return { zone, demand: d, supply: s, ...classifySurge(d, s), computed_at: now };
  });
  const m = redis.multi().del(K.surge);
  if (out.length) m.hset(K.surge, Object.fromEntries(out.map((z) => [z.zone, JSON.stringify(z)])));
  await m.exec();
  return out;
}

export async function getSurge(zone: string): Promise<ZoneSurge> {
  const raw = await redis.hget(K.surge, zone);
  if (raw) return JSON.parse(raw) as ZoneSurge;
  return { zone, demand: 0, supply: 0, ratio: 0, level: 'NORMAL', multiplier: 1, computed_at: new Date().toISOString() };
}

export async function allSurge(): Promise<ZoneSurge[]> {
  const raw = await redis.hvals(K.surge);
  return raw.map((r) => JSON.parse(r) as ZoneSurge).sort((a, b) => b.ratio - a.ratio);
}
