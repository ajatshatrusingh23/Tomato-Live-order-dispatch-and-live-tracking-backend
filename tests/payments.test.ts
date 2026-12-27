import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { signPayload } from '../src/modules/payments/signature.js';
import { type Actors, actors, api, placeOrder, startServer, waitFor, webhookRequest } from './helpers.js';

let server: Awaited<ReturnType<typeof startServer>>;
let A: Actors;

beforeAll(async () => {
  server = await startServer();
  A = await actors({ riders: 0, restaurants: 1, customers: 1 });
});
afterAll(() => server.close());

const event = (orderId: string, amount: number, type = 'payment.succeeded') => ({ id: `evt_${randomUUID()}`, type, data: { order_id: orderId, amount } });
const getOrder = async (id: string) => (await api('GET', `/api/orders/${id}`, { token: A.customers[0].token })).body;

describe('payment webhook', () => {
  it('accepts a correctly signed event: order becomes PAID and ACCEPTED', async () => {
    const o = await placeOrder(A.customers[0], A.restaurants[0].id);
    const r = await api('POST', '/api/payments/webhook', webhookRequest(event(o.id, o.total)));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ received: true, duplicate: false, outcome: 'paid_and_accepted', order: { status: 'ACCEPTED', payment_status: 'PAID' } });
  });

  it('rejects forged signatures and leaves the order unpaid', async () => {
    const o = await placeOrder(A.customers[0], A.restaurants[0].id);
    const raw = JSON.stringify(event(o.id, o.total));
    const wrongSecret = await api('POST', '/api/payments/webhook', { raw, headers: { 'content-type': 'application/json', 'x-signature': signPayload('whsec_attacker', raw) } });
    expect(wrongSecret.status).toBe(401);
    expect(wrongSecret.body.error.code).toBe('SIGNATURE_INVALID');

    const signed = webhookRequest(event(o.id, o.total));
    const tampered = await api('POST', '/api/payments/webhook', { raw: signed.raw.replace(String(o.total), '1'), headers: signed.headers });
    expect(tampered.status).toBe(401);

    const missing = await api('POST', '/api/payments/webhook', { raw, headers: { 'content-type': 'application/json' } });
    expect(missing.status).toBe(400);
    expect(missing.body.error.code).toBe('SIGNATURE_MALFORMED');
    expect((await getOrder(o.id)).payment_status).toBe('PENDING');
  });

  it('rejects stale timestamps (replay window) and byte-identical replays', async () => {
    const o = await placeOrder(A.customers[0], A.restaurants[0].id);
    const old = webhookRequest(event(o.id, o.total), Math.floor(Date.now() / 1000) - 600);
    const stale = await api('POST', '/api/payments/webhook', old);
    expect(stale.status).toBe(401);
    expect(stale.body.error.code).toBe('SIGNATURE_EXPIRED');

    const fresh = webhookRequest(event(o.id, o.total));
    expect((await api('POST', '/api/payments/webhook', fresh)).status).toBe(200);
    const replay = await api('POST', '/api/payments/webhook', fresh);
    expect(replay.status).toBe(409);
    expect(replay.body.error.code).toBe('WEBHOOK_REPLAYED');
  });

  it('processes a provider retry of the same event (re-signed) exactly once', async () => {
    const o = await placeOrder(A.customers[0], A.restaurants[0].id);
    const e = event(o.id, o.total);
    const first = await api('POST', '/api/payments/webhook', webhookRequest(e, Math.floor(Date.now() / 1000) - 1));
    const retry = await api('POST', '/api/payments/webhook', webhookRequest(e));
    expect(first.body.outcome).toBe('paid_and_accepted');
    expect(retry.status).toBe(200);
    expect(retry.body).toMatchObject({ duplicate: true, outcome: 'paid_and_accepted' });
    const events = await api('GET', `/api/orders/${o.id}/events`, { token: A.customers[0].token });
    expect(events.body.events.filter((x: { type: string }) => x.type === 'PAYMENT_SUCCEEDED')).toHaveLength(1);
  });

  it('handles 20 concurrent deliveries of one event with a single effect', async () => {
    const o = await placeOrder(A.customers[0], A.restaurants[0].id);
    const e = event(o.id, o.total);
    const now = Math.floor(Date.now() / 1000);
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => api('POST', '/api/payments/webhook', webhookRequest(e, now - (i % 5)))));
    const applied = results.filter((r) => r.status === 200 && !r.body.duplicate);
    expect(applied).toHaveLength(1);
    expect(results.every((r) => r.status === 200 || r.body.error?.code === 'WEBHOOK_REPLAYED')).toBe(true);
    const events = await api('GET', `/api/orders/${o.id}/events`, { token: A.customers[0].token });
    expect(events.body.events.filter((x: { type: string }) => x.type === 'STATUS_CHANGED')).toHaveLength(1);
  });

  it('does not accept the order when the amount is wrong', async () => {
    const o = await placeOrder(A.customers[0], A.restaurants[0].id);
    const r = await api('POST', '/api/payments/webhook', webhookRequest(event(o.id, o.total - 50)));
    expect(r.body.outcome).toBe('amount_mismatch');
    expect(await getOrder(o.id)).toMatchObject({ status: 'PLACED', payment_status: 'PENDING' });
    // minor units are understood too
    const ok = await api('POST', '/api/payments/webhook', webhookRequest(event(o.id, Math.round(o.total * 100))));
    expect(ok.body.outcome).toBe('paid_and_accepted');
  });

  it('cancels the order when payment fails', async () => {
    const o = await placeOrder(A.customers[0], A.restaurants[0].id);
    const r = await api('POST', '/api/payments/webhook', webhookRequest(event(o.id, o.total, 'payment.failed')));
    expect(r.body.outcome).toBe('payment_failed');
    expect(await getOrder(o.id)).toMatchObject({ status: 'CANCELLED', payment_status: 'FAILED' });
  });

  it('returns 404 for unknown orders so the provider retries', async () => {
    const r = await api('POST', '/api/payments/webhook', webhookRequest(event(randomUUID(), 10)));
    expect(r.status).toBe(404);
  });

  it('mock provider sends a signed webhook asynchronously', async () => {
    const o = await placeOrder(A.customers[0], A.restaurants[0].id);
    const r = await api('POST', '/api/payments/mock/checkout', { token: A.customers[0].token, body: { order_id: o.id } });
    expect(r.status).toBe(202);
    const paid = await waitFor(async () => {
      const cur = await getOrder(o.id);
      return cur.payment_status === 'PAID' ? cur : null;
    });
    expect(paid.status).toBe('ACCEPTED');
  });
});
