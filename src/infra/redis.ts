import { Redis } from 'ioredis';
import { config } from '../config.js';

const P = config.redisPrefix;

/** Every Redis key the app uses, in one place. */
export const K = {
  geo: `${P}geo:riders`, // GEO set: online riders' last position
  seen: `${P}riders:seen`, // ZSET rider -> last ping (ms); drives offline detection
  loc: (riderId: string) => `${P}rider:${riderId}:loc`, // HASH lat,lng,ts,speed,heading
  riderOrders: (riderId: string) => `${P}rider:${riderId}:orders`, // SET of active order ids
  ctx: (orderId: string) => `${P}order:${orderId}:ctx`, // JSON tracking context (no DB on hot path)
  eta: (orderId: string) => `${P}order:${orderId}:eta`, // last published ETA, for smoothing
  trail: (orderId: string) => `${P}order:${orderId}:trail`, // capped LIST of rider positions
  surge: `${P}surge:zones`, // HASH zone -> surge JSON
  lock: (name: string) => `${P}lock:${name}`,
  rate: (bucket: string, key: string, window: number) => `${P}rl:${bucket}:${key}:${window}`,
  stats: `${P}stats`,
  channel: (name: string) => `${P}ch:${name}`,
};

export function createRedis(name: string, opts: { forBull?: boolean } = {}): Redis {
  const client = new Redis(config.redisUrl, {
    connectionName: `tomato:${name}`,
    // BullMQ requires null here; normal commands fail fast instead of hanging forever.
    maxRetriesPerRequest: opts.forBull ? null : 3,
    enableReadyCheck: true,
  });
  client.on('error', (err) => {
    if (!config.isTest) console.error(`[redis:${name}]`, err.message);
  });
  return client;
}

export const redis = createRedis('main');
