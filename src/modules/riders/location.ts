import { config } from '../../config.js';
import { K, redis } from '../../infra/redis.js';
import { type LatLng, haversineM, round6 } from '../../lib/geo.js';

export interface RiderLocation extends LatLng {
  ts: number;
  speed: number | null;
  heading: number | null;
}

export interface PingInput extends LatLng {
  heading?: number;
  speed?: number;
  recordedAt?: number;
}

export interface PingResult {
  accepted: boolean;
  reason?: 'OUT_OF_ORDER';
  cameOnline: boolean;
  location: RiderLocation;
  activeOrderIds: string[];
}

function parseLoc(v: (string | null)[]): RiderLocation | null {
  const [lat, lng, ts, speed, heading] = v;
  if (lat == null || lng == null || ts == null) return null;
  return {
    lat: Number(lat),
    lng: Number(lng),
    ts: Number(ts),
    speed: speed ? Number(speed) : null,
    heading: heading ? Number(heading) : null,
  };
}

export async function getRiderLocation(riderId: string): Promise<RiderLocation | null> {
  return parseLoc(await redis.hmget(K.loc(riderId), 'lat', 'lng', 'ts', 'speed', 'heading'));
}

export async function getRiderLocations(ids: string[]): Promise<Map<string, RiderLocation>> {
  const out = new Map<string, RiderLocation>();
  if (!ids.length) return out;
  const p = redis.pipeline();
  for (const id of ids) p.hmget(K.loc(id), 'lat', 'lng', 'ts', 'speed', 'heading');
  const res = (await p.exec()) ?? [];
  res.forEach(([err, v], i) => {
    const loc = err ? null : parseLoc(v as (string | null)[]);
    if (loc) out.set(ids[i], loc);
  });
  return out;
}

/**
 * The write path for 5-second pings. Two Redis round trips, zero Postgres:
 *   1. read the previous fix (for out-of-order rejection and speed estimation)
 *   2. one MULTI: GEOADD (nearest-rider index) + HSET (latest fix) + ZADD (presence) + SMEMBERS (active orders)
 * ZADD returning 1 means the rider was not in the presence set, i.e. they just came online.
 */
export async function ingestPing(riderId: string, p: PingInput): Promise<PingResult> {
  const now = Date.now();
  const ts = p.recordedAt && p.recordedAt <= now + 5_000 && p.recordedAt >= now - 120_000 ? p.recordedAt : now;
  const prev = parseLoc(await redis.hmget(K.loc(riderId), 'lat', 'lng', 'ts', 'speed', 'heading'));

  if (prev && ts < prev.ts) {
    const activeOrderIds = await redis.smembers(K.riderOrders(riderId));
    await redis.zadd(K.seen, now, riderId); // still proves the rider is alive
    return { accepted: false, reason: 'OUT_OF_ORDER', cameOnline: false, location: prev, activeOrderIds };
  }

  // Speed: trust the device if it reports one, else derive from consecutive fixes, EWMA-smoothed.
  let speed = typeof p.speed === 'number' && p.speed >= 0 ? p.speed : null;
  if (speed === null && prev) {
    const dt = (ts - prev.ts) / 1000;
    if (dt >= 1 && dt <= 120) {
      const inst = Math.min(haversineM(prev, p) / dt, 40); // > 144 km/h is a GPS jump, cap it
      speed = prev.speed != null ? 0.7 * prev.speed + 0.3 * inst : inst;
    } else speed = prev.speed;
  }

  const loc: RiderLocation = {
    lat: round6(p.lat),
    lng: round6(p.lng),
    ts,
    speed: speed == null ? null : Math.round(speed * 100) / 100,
    heading: typeof p.heading === 'number' ? p.heading : null,
  };
  const fields: Record<string, string | number> = { lat: loc.lat, lng: loc.lng, ts: loc.ts };
  if (loc.speed != null) fields.speed = loc.speed;
  if (loc.heading != null) fields.heading = loc.heading;

  const res = await redis
    .multi()
    .geoadd(K.geo, loc.lng, loc.lat, riderId)
    .hset(K.loc(riderId), fields)
    .expire(K.loc(riderId), 6 * 3600)
    .zadd(K.seen, now, riderId)
    .smembers(K.riderOrders(riderId))
    .hincrby(K.stats, 'pings', 1)
    .exec();
  if (!res) throw new Error('redis transaction aborted');
  const cameOnline = Number(res[3][1]) === 1;
  return { accepted: true, cameOnline, location: loc, activeOrderIds: (res[4][1] as string[]) ?? [] };
}

/** Puts a rider on the map immediately (used by the eval actor hook so new riders are dispatchable). */
export async function seedRiderPosition(riderId: string, at: LatLng): Promise<void> {
  const now = Date.now();
  await redis
    .multi()
    .geoadd(K.geo, at.lng, at.lat, riderId)
    .hset(K.loc(riderId), { lat: at.lat, lng: at.lng, ts: now })
    .expire(K.loc(riderId), 6 * 3600)
    .zadd(K.seen, now, riderId)
    .exec();
}

export interface NearbyRider {
  riderId: string;
  distanceM: number;
  lat: number;
  lng: number;
  lastSeenMs: number;
}

/**
 * Nearest online riders: GEOSEARCH (O(log N + M)) for the radius, then drop anyone whose last
 * ping is older than the offline threshold, even if the sweeper hasn't removed them yet.
 */
export async function nearbyRiders(center: LatLng, radiusKm: number, count: number): Promise<NearbyRider[]> {
  const raw = (await redis.call(
    'GEOSEARCH', K.geo, 'FROMLONLAT', String(center.lng), String(center.lat),
    'BYRADIUS', String(radiusKm), 'km', 'ASC', 'COUNT', String(count), 'WITHDIST', 'WITHCOORD',
  )) as Array<[string, string, [string, string]]>;
  if (!raw.length) return [];
  const scores = await redis.zmscore(K.seen, ...raw.map((r) => r[0]));
  const cutoff = Date.now() - config.dispatch.riderOfflineSec * 1000;
  const out: NearbyRider[] = [];
  raw.forEach(([id, dist, [lng, lat]], i) => {
    const seen = scores[i] == null ? 0 : Number(scores[i]);
    if (seen < cutoff) return;
    out.push({ riderId: id, distanceM: Math.round(Number(dist) * 1000), lat: Number(lat), lng: Number(lng), lastSeenMs: seen });
  });
  return out;
}
