import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Actors, actors, api, pay, placeOrder, startServer } from './helpers.js';

let server: Awaited<ReturnType<typeof startServer>>;
let A: Actors;

beforeAll(async () => {
  server = await startServer();
  A = await actors({ riders: 1, restaurants: 2, customers: 2 });
});
afterAll(() => server.close());

const restaurant = () => A.restaurants[0];
const customer = () => A.customers[0];

describe('auth, roles and error format', () => {
  it('rejects missing and forged tokens with the standard error shape', async () => {
    const none = await api('GET', '/api/orders');
    expect(none.status).toBe(401);
    expect(none.body.error).toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(none.body.error.request_id).toBeTruthy();
    const forged = await api('GET', '/api/orders', { token: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.bad' });
    expect(forged.status).toBe(401);
  });

  it('enforces roles', async () => {
    const r = await api('POST', '/api/orders', { token: A.riders[0].token, headers: { 'idempotency-key': 'k' }, body: { restaurant_id: restaurant().id } });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('ROLE_NOT_ALLOWED');
    const ops = await api('GET', '/api/ops/metrics', { token: customer().token });
    expect(ops.status).toBe(403);
    const asAdmin = await api('GET', '/api/ops/metrics', { token: A.admin.token });
    expect(asAdmin.status).toBe(200);
  });

  it('returns field-level validation errors', async () => {
    const r = await api('POST', '/api/orders', {
      token: customer().token,
      headers: { 'idempotency-key': randomUUID() },
      body: { items: [{ name: 'x', quantity: 0 }] },
    });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('VALIDATION_ERROR');
    expect(r.body.error.details.map((d: { field: string }) => d.field)).toContain('restaurant_id');
    const loc = await api('POST', `/api/riders/${A.riders[0].id}/location`, { token: A.riders[0].token, body: { lat: 123, lng: 77 } });
    expect(loc.status).toBe(400);
  });

  it('supports register + login', async () => {
    const email = `c${Date.now()}@test.dev`;
    const reg = await api('POST', '/api/auth/register', { body: { role: 'customer', name: 'Asha', email, password: 'longpassword', lat: 12.97, lng: 77.59 } });
    expect(reg.status).toBe(201);
    const dup = await api('POST', '/api/auth/register', { body: { role: 'customer', name: 'Asha', email, password: 'longpassword' } });
    expect(dup.status).toBe(409);
    const bad = await api('POST', '/api/auth/login', { body: { email, password: 'wrong-password' } });
    expect(bad.status).toBe(401);
    const ok = await api('POST', '/api/auth/login', { body: { email, password: 'longpassword' } });
    expect(ok.status).toBe(200);
    const me = await api('GET', '/api/auth/me', { token: ok.body.token });
    expect(me.body.principal.role).toBe('customer');
  });

  it('serves OpenAPI docs', async () => {
    const r = await api('GET', '/docs/json');
    expect(r.status).toBe(200);
    expect(Object.keys(r.body.paths)).toEqual(expect.arrayContaining(['/api/orders', '/api/orders/{id}/status', '/api/riders/{id}/location', '/api/payments/webhook', '/api/support/ask', '/api/eval/actors']));
  });
});

describe('idempotent order creation', () => {
  it('requires an Idempotency-Key', async () => {
    const r = await api('POST', '/api/orders', { token: customer().token, body: { restaurant_id: restaurant().id } });
    expect(r.status).toBe(400);
    expect(r.body.error.details).toMatchObject({ header: 'Idempotency-Key' });
  });

  it('returns the same order for a retried key and rejects the key with a different body', async () => {
    const key = randomUUID();
    const body = { restaurant_id: restaurant().id, items: [{ name: 'Masala Dosa', quantity: 1 }] };
    const a = await api('POST', '/api/orders', { token: customer().token, headers: { 'idempotency-key': key }, body });
    const b = await api('POST', '/api/orders', { token: customer().token, headers: { 'idempotency-key': key }, body });
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(b.body.id).toBe(a.body.id);
    expect(b.headers.get('idempotent-replayed')).toBe('true');
    expect(a.body).toMatchObject({ status: 'PLACED', total: expect.any(Number) });
    const c = await api('POST', '/api/orders', { token: customer().token, headers: { 'idempotency-key': key }, body: { ...body, items: [{ name: 'Masala Dosa', quantity: 3 }] } });
    expect(c.status).toBe(422);
    expect(c.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('creates exactly one order under 25 concurrent retries', async () => {
    const key = randomUUID();
    const body = { restaurant_id: restaurant().id };
    const results = await Promise.all(Array.from({ length: 25 }, () => api('POST', '/api/orders', { token: customer().token, headers: { 'idempotency-key': key }, body })));
    expect(results.every((r) => r.status === 201)).toBe(true);
    expect(new Set(results.map((r) => r.body.id)).size).toBe(1);
  });

  it('scopes keys per customer', async () => {
    const key = randomUUID();
    const body = { restaurant_id: restaurant().id };
    const a = await api('POST', '/api/orders', { token: A.customers[0].token, headers: { 'idempotency-key': key }, body });
    const b = await api('POST', '/api/orders', { token: A.customers[1].token, headers: { 'idempotency-key': key }, body });
    expect(a.body.id).not.toBe(b.body.id);
  });

  it('prices menu items server-side and ignores client prices for them', async () => {
    const o = await placeOrder(customer(), restaurant().id, { items: [{ name: 'Veg Burger', quantity: 2, price: 1 }] });
    expect(o.items[0]).toMatchObject({ name: 'Veg Burger', unit_price: 149, price_source: 'menu' });
    expect(o.total).toBe(o.subtotal + o.delivery_fee);
  });
});

describe('state machine over HTTP', () => {
  it('rejects acceptance before payment, then follows the legal path', async () => {
    const o = await placeOrder(customer(), restaurant().id);
    const early = await api('POST', `/api/orders/${o.id}/status`, { token: restaurant().token, body: { status: 'ACCEPTED' } });
    expect(early.status).toBe(409);
    expect(early.body.error.code).toBe('PAYMENT_REQUIRED');

    const skip = await api('POST', `/api/orders/${o.id}/status`, { token: restaurant().token, body: { status: 'READY' } });
    expect(skip.status).toBe(409);
    expect(skip.body.error).toMatchObject({ code: 'ILLEGAL_TRANSITION', details: { from: 'PLACED', to: 'READY' } });

    const paid = await pay(o.id, o.total);
    expect(paid.body.outcome).toBe('paid_and_accepted');
    // Re-sending the current status is a safe no-op.
    const again = await api('POST', `/api/orders/${o.id}/status`, { token: restaurant().token, body: { status: 'ACCEPTED' } });
    expect(again.status).toBe(200);
    expect(again.body.status).toBe('ACCEPTED');

    const wrongRole = await api('POST', `/api/orders/${o.id}/status`, { token: customer().token, body: { status: 'READY' } });
    expect(wrongRole.status).toBe(403);
    const otherRestaurant = await api('POST', `/api/orders/${o.id}/status`, { token: A.restaurants[1].token, body: { status: 'READY' } });
    expect(otherRestaurant.status).toBe(403);

    const ready = await api('POST', `/api/orders/${o.id}/status`, { token: restaurant().token, body: { status: 'READY' } });
    expect(ready.body.status).toBe('READY');
    const back = await api('POST', `/api/orders/${o.id}/status`, { token: restaurant().token, body: { status: 'ACCEPTED' } });
    expect(back.status).toBe(409);
    const unassignedPickup = await api('POST', `/api/orders/${o.id}/status`, { token: A.riders[0].token, body: { status: 'PICKED_UP' } });
    expect(unassignedPickup.status).toBe(403);
  });

  it('applies cancellation rules and refunds paid orders', async () => {
    const o = await placeOrder(customer(), restaurant().id);
    await pay(o.id, o.total);
    const c = await api('POST', `/api/orders/${o.id}/status`, { token: customer().token, body: { status: 'cancelled', reason: 'changed my mind' } });
    expect(c.status).toBe(200);
    expect(c.body).toMatchObject({ status: 'CANCELLED', payment_status: 'REFUNDED', cancellation: { by: 'customer' } });
    const after = await api('POST', `/api/orders/${o.id}/status`, { token: A.admin.token, body: { status: 'ACCEPTED' } });
    expect(after.status).toBe(409);

    const ready = await placeOrder(customer(), restaurant().id);
    await pay(ready.id, ready.total);
    await api('POST', `/api/orders/${ready.id}/status`, { token: restaurant().token, body: { status: 'READY' } });
    const late = await api('POST', `/api/orders/${ready.id}/status`, { token: customer().token, body: { status: 'CANCELLED' } });
    expect(late.status).toBe(403);
    const byRestaurant = await api('POST', `/api/orders/${ready.id}/status`, { token: restaurant().token, body: { status: 'CANCELLED' } });
    expect(byRestaurant.body.status).toBe('CANCELLED');
  });

  it('hides orders from other customers', async () => {
    const o = await placeOrder(customer(), restaurant().id);
    expect((await api('GET', `/api/orders/${o.id}`, { token: A.customers[1].token })).status).toBe(403);
    expect((await api('GET', `/api/orders/${randomUUID()}`, { token: customer().token })).status).toBe(404);
    expect((await api('GET', '/api/orders/not-a-uuid', { token: customer().token })).status).toBe(404);
    const mine = await api('GET', `/api/orders/${o.id}`, { token: customer().token });
    expect(mine.body).toMatchObject({ id: o.id, status: 'PLACED', eta: { stage: 'awaiting_payment' } });
  });
});

describe('rate limiting', () => {
  it('throttles login attempts per IP with 429 and Retry-After', async () => {
    let last;
    for (let i = 0; i < 25; i++) last = await api('POST', '/api/auth/login', { body: { email: 'nobody@x.dev', password: 'whatever1' } });
    expect(last!.status).toBe(429);
    expect(last!.body.error.code).toBe('RATE_LIMITED');
    expect(Number(last!.headers.get('retry-after'))).toBeGreaterThan(0);
  });
});
