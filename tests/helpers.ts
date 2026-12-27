import { randomUUID } from 'node:crypto';
import { buildApp } from '../src/app.js';
import { hub } from '../src/infra/bus.js';
import { pool } from '../src/infra/db.js';
import { closeQueue } from '../src/infra/queue.js';
import { redis } from '../src/infra/redis.js';
import { startWorker } from '../src/modules/dispatch/worker.js';
import { signPayload } from '../src/modules/payments/signature.js';

export const BASE = 'http://127.0.0.1:3999';
const silent = { info: () => undefined, error: () => undefined };

export async function startServer(opts: { worker?: boolean } = {}) {
  const app = await buildApp();
  await app.listen({ port: 3999, host: '127.0.0.1' });
  const worker = opts.worker === false ? null : startWorker(silent);
  return {
    app,
    async close() {
      await worker?.close();
      await app.close();
      await closeQueue();
      await hub.close();
      await redis.quit();
      await pool.end();
    },
  };
}

export interface Res<T = any> {
  status: number;
  body: T;
  headers: Headers;
}

export async function api<T = any>(method: string, path: string, opts: { token?: string; body?: unknown; headers?: Record<string, string>; raw?: string } = {}): Promise<Res<T>> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  let body: string | undefined = opts.raw;
  if (opts.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  const res = await fetch(BASE + path, { method, headers, body });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    /* not json */
  }
  return { status: res.status, body: parsed as T, headers: res.headers };
}

let zone = Math.floor(Math.random() * 10_000);
/** Each test gets its own neighbourhood >= 50 km from any other, so riders from other tests never interfere. */
export function freshArea() {
  zone++;
  return { lat: -50 + (zone % 200) * 0.5, lng: -170 + (Math.floor(zone / 200) % 680) * 0.5 };
}

export interface Actors {
  riders: Array<{ id: string; token: string; capacity: number; location: { lat: number; lng: number } }>;
  restaurants: Array<{ id: string; token: string; location: { lat: number; lng: number } }>;
  customers: Array<{ id: string; token: string; location: { lat: number; lng: number } }>;
  admin: { id: string; token: string };
}

export async function actors(o: { riders?: number; restaurants?: number; customers?: number; capacity?: number; near?: { lat: number; lng: number } }): Promise<Actors> {
  const r = await api<Actors>('POST', '/api/eval/actors', {
    body: { riders: o.riders ?? 0, restaurants: o.restaurants ?? 1, customers: o.customers ?? 1, near: o.near ?? freshArea(), rider_capacity: o.capacity ?? 2, admin: true },
  });
  if (r.status !== 201) throw new Error(`actors failed: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}

export function webhookRequest(event: unknown, t?: number) {
  const raw = JSON.stringify(event);
  return { raw, headers: { 'content-type': 'application/json', 'x-signature': signPayload('whsec_aiopen_r2_test', raw, t) } };
}

export async function pay(orderId: string, amount: number) {
  const w = webhookRequest({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: orderId, amount } });
  return api('POST', '/api/payments/webhook', w);
}

export async function placeOrder(customer: { token: string }, restaurantId: string, extra: Record<string, unknown> = {}) {
  const r = await api('POST', '/api/orders', {
    token: customer.token,
    headers: { 'idempotency-key': randomUUID() },
    body: { restaurant_id: restaurantId, items: [{ name: 'Veg Burger', quantity: 2 }], ...extra },
  });
  if (r.status !== 201) throw new Error(`order failed: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}

/** PLACED -> paid (auto-accepted) -> READY. Dispatch starts as soon as it is READY. */
export async function readyOrder(customer: { token: string }, restaurant: { id: string; token: string }, extra: Record<string, unknown> = {}) {
  const order = await placeOrder(customer, restaurant.id, extra);
  const p = await pay(order.id, order.total);
  if (p.status !== 200) throw new Error(`pay failed ${p.status} ${JSON.stringify(p.body)}`);
  const r = await api('POST', `/api/orders/${order.id}/status`, { token: restaurant.token, body: { status: 'READY' } });
  if (r.status !== 200) throw new Error(`ready failed ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}

export async function ping(rider: { id: string; token: string }, lat: number, lng: number, extra: Record<string, unknown> = {}) {
  return api('POST', `/api/riders/${rider.id}/location`, { token: rider.token, body: { lat, lng, ...extra } });
}

export async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 10_000, everyMs = 100): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

export async function offersFor(rider: { id: string; token: string }) {
  const r = await api<{ offers: Array<{ offer_id: string; order_id: string }> }>('GET', `/api/riders/${rider.id}/offers`, { token: rider.token });
  return r.body.offers;
}

export async function waitForOffer(rider: { id: string; token: string }, orderId?: string, timeoutMs = 8000) {
  return waitFor(async () => (await offersFor(rider)).find((o) => !orderId || o.order_id === orderId), timeoutMs);
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
