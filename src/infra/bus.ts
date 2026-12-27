import type { Redis } from 'ioredis';
import { K, createRedis, redis } from './redis.js';

export interface BusMessage {
  event: string;
  data: unknown;
  ts: number;
}

type Listener = (msg: BusMessage) => void;

/**
 * Realtime fan-out. Publishers (location ingestion, state machine, dispatcher) PUBLISH to Redis;
 * every API instance subscribes only to channels that have a connected client on that instance,
 * ref-counted, so N instances x M streams costs one Redis subscription per (instance, channel).
 */
class Hub {
  private sub: Redis | null = null;
  private listeners = new Map<string, Set<Listener>>();

  private connection(): Redis {
    if (!this.sub) {
      this.sub = createRedis('subscriber', { forBull: true });
      this.sub.on('message', (channel: string, raw: string) => {
        const set = this.listeners.get(channel);
        if (!set?.size) return;
        let msg: BusMessage;
        try {
          msg = JSON.parse(raw) as BusMessage;
        } catch {
          return;
        }
        for (const fn of set) fn(msg);
      });
    }
    return this.sub;
  }

  async subscribe(name: string, fn: Listener): Promise<() => Promise<void>> {
    const channel = K.channel(name);
    let set = this.listeners.get(channel);
    if (!set) {
      set = new Set();
      this.listeners.set(channel, set);
      await this.connection().subscribe(channel);
    }
    set.add(fn);
    return async () => {
      const s = this.listeners.get(channel);
      if (!s) return;
      s.delete(fn);
      if (s.size === 0) {
        this.listeners.delete(channel);
        await this.sub?.unsubscribe(channel).catch(() => undefined);
      }
    };
  }

  get localSubscriptions(): number {
    return this.listeners.size;
  }

  async close(): Promise<void> {
    this.listeners.clear();
    if (this.sub) await this.sub.quit().catch(() => undefined);
    this.sub = null;
  }
}

export const hub = new Hub();

export async function publish(name: string, event: string, data: unknown): Promise<void> {
  const msg: BusMessage = { event, data, ts: Date.now() };
  await redis.publish(K.channel(name), JSON.stringify(msg));
}

export const channels = {
  order: (id: string) => `order:${id}`,
  rider: (id: string) => `rider:${id}`,
  ops: 'ops',
};
