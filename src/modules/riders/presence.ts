import { config } from '../../config.js';
import { pool } from '../../infra/db.js';
import { channels, publish } from '../../infra/bus.js';
import { K, redis } from '../../infra/redis.js';
import { expireOffersForRiders } from '../dispatch/offers.js';

// Remove only riders that are still stale at removal time: a ping that lands between the
// ZRANGEBYSCORE read and the removal must not knock a live rider offline.
const REMOVE_STALE = `
local removed = {}
for i, id in ipairs(ARGV) do
  if i > 1 then
    local s = redis.call('ZSCORE', KEYS[1], id)
    if s and tonumber(s) <= tonumber(ARGV[1]) then
      redis.call('ZREM', KEYS[1], id)
      redis.call('ZREM', KEYS[2], id)
      table.insert(removed, id)
    end
  end
end
return removed
`;

/**
 * Riders silent for RIDER_OFFLINE_SEC (60 s) go offline: removed from the GEO index (so no
 * new offers), marked offline in Postgres, and any offer waiting on them is withdrawn at once
 * instead of burning the rest of its 30 s window.
 */
export async function sweepOfflineRiders(): Promise<string[]> {
  const cutoff = Date.now() - config.dispatch.riderOfflineSec * 1000;
  const stale = await redis.zrangebyscore(K.seen, '-inf', cutoff, 'LIMIT', 0, 1000);
  if (!stale.length) return [];
  const removed = (await redis.eval(REMOVE_STALE, 2, K.seen, K.geo, cutoff, ...stale)) as string[];
  if (!removed.length) return [];
  await pool.query('UPDATE riders SET online = false, last_seen_at = now() WHERE id = ANY($1::uuid[])', [removed]);
  await expireOffersForRiders(removed, 'RIDER_OFFLINE');
  await publish(channels.ops, 'riders_offline', { rider_ids: removed, at: new Date().toISOString() });
  return removed;
}

/**
 * Redis presence is authoritative; this brings Postgres back in line with it. It closes the race
 * where a rider pings between the sweeper's Redis removal and its `online = false` write (the
 * ping's markOnline is then a no-op and the late write would strand a live rider offline).
 */
export async function reconcilePresence(): Promise<string[]> {
  const cutoff = Date.now() - config.dispatch.riderOfflineSec * 1000;
  const fresh = await redis.zrangebyscore(K.seen, cutoff, '+inf');
  if (!fresh.length) return [];
  const r = await pool.query<{ id: string }>('UPDATE riders SET online = true, last_seen_at = now() WHERE id = ANY($1::uuid[]) AND NOT online RETURNING id', [fresh]);
  return r.rows.map((row) => row.id);
}

export async function markOnline(riderId: string): Promise<boolean> {
  const r = await pool.query('UPDATE riders SET online = true, last_seen_at = now() WHERE id = $1 AND NOT online RETURNING id', [riderId]);
  return (r.rowCount ?? 0) > 0;
}
