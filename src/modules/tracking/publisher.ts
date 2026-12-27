import { channels, publish } from '../../infra/bus.js';
import { K, redis } from '../../infra/redis.js';
import type { RiderLocation } from '../riders/location.js';
import { getContexts } from './context.js';
import { etaFor } from './eta.js';

/**
 * Fan-out for one ping: for each order the rider is carrying, recompute that order's ETA
 * (route-aware, so a batched second order accounts for the first drop) and publish it to the
 * order's channel. Customers' SSE streams receive it within milliseconds.
 */
export async function publishRiderLocation(riderId: string, loc: RiderLocation, orderIds: string[]): Promise<void> {
  if (!orderIds.length) return;
  const ctxs = await getContexts(orderIds);
  await Promise.all(
    ctxs
      .filter((c) => c.rider_id === riderId && (c.status === 'READY' || c.status === 'PICKED_UP'))
      .map(async (ctx) => {
        const eta = await etaFor(ctx, { rider: loc });
        const point = JSON.stringify({ lat: loc.lat, lng: loc.lng, ts: loc.ts });
        await redis.multi().lpush(K.trail(ctx.id), point).ltrim(K.trail(ctx.id), 0, 299).expire(K.trail(ctx.id), 86_400).exec();
        await publish(channels.order(ctx.id), 'location', {
          order_id: ctx.id,
          rider_id: riderId,
          status: ctx.status,
          lat: loc.lat,
          lng: loc.lng,
          heading: loc.heading,
          speed_mps: loc.speed,
          recorded_at: new Date(loc.ts).toISOString(),
          eta,
        });
      }),
  );
}
