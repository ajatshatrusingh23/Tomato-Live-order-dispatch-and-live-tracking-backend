import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { many, pool } from '../src/infra/db.js';
import { K, redis } from '../src/infra/redis.js';
import { dispatchOrder } from '../src/modules/dispatch/dispatcher.js';
import { reconcilePresence, sweepOfflineRiders } from '../src/modules/riders/presence.js';
import { integrityReport } from '../src/modules/ops/routes.js';
import { BASE, actors, api, freshArea, offersFor, ping, readyOrder, sleep, startServer, waitFor, waitForOffer } from './helpers.js';

let server: Awaited<ReturnType<typeof startServer>>;
beforeAll(async () => {
  server = await startServer();
});
afterAll(async () => {
  const report = await integrityReport();
  expect(report.checks.filter((c) => c.violations > 0)).toEqual([]);
  await server.close();
});

const at = (c: { lat: number; lng: number }, dLatM: number, dLngM = 0) => ({ lat: c.lat + dLatM / 111_320, lng: c.lng + dLngM / (111_320 * Math.cos((c.lat * Math.PI) / 180)) });

/** Places every rider deterministically: pings overwrite the random spawn position. */
async function placeRiders(riders: Array<{ id: string; token: string }>, positions: Array<{ lat: number; lng: number }>) {
  await Promise.all(riders.map((r, i) => ping(r, positions[i].lat, positions[i].lng)));
}

describe('dispatch', () => {
  it('offers a READY order to the nearest free rider', async () => {
    const near = freshArea();
    const A = await actors({ riders: 3, restaurants: 1, customers: 1, near });
    const R = A.restaurants[0].location;
    await placeRiders(A.riders, [at(R, 2500), at(R, 300), at(R, 1200)]);
    const order = await readyOrder(A.customers[0], A.restaurants[0]);
    const offer = await waitForOffer(A.riders[1], order.id);
    expect(offer.order_id).toBe(order.id);
    expect(await offersFor(A.riders[0])).toHaveLength(0);
    expect(await offersFor(A.riders[2])).toHaveLength(0);
  });

  it('never creates two live offers for one order under 30 parallel dispatchers', async () => {
    const A = await actors({ riders: 10, restaurants: 1, customers: 1 });
    const order = await readyOrder(A.customers[0], A.restaurants[0]);
    const outcomes = await Promise.all(Array.from({ length: 30 }, () => dispatchOrder(order.id)));
    const live = await many(pool, `SELECT * FROM offers WHERE order_id = $1 AND status = 'PENDING'`, [order.id]);
    expect(live).toHaveLength(1);
    expect(outcomes.filter((o) => o.outcome === 'offered').length).toBeLessThanOrEqual(1);
  });

  it('accepts exactly once under 20 concurrent accepts of the same offer', async () => {
    const A = await actors({ riders: 1, restaurants: 1, customers: 1 });
    const order = await readyOrder(A.customers[0], A.restaurants[0]);
    const offer = await waitForOffer(A.riders[0], order.id);
    const rs = await Promise.all(Array.from({ length: 20 }, () => api('POST', `/api/riders/${A.riders[0].id}/offers/${offer.offer_id}/accept`, { token: A.riders[0].token })));
    expect(rs.every((r) => r.status === 200)).toBe(true);
    expect(rs.filter((r) => r.body.idempotent === false)).toHaveLength(1);
    const o = await api('GET', `/api/orders/${order.id}`, { token: A.customers[0].token });
    expect(o.body.rider_id).toBe(A.riders[0].id);
    const r = await api('GET', `/api/riders/${A.riders[0].id}`, { token: A.riders[0].token });
    expect(r.body).toMatchObject({ active_orders: 1, reserved: 0 });
  });

  it('never exceeds rider capacity when many orders compete for one rider', async () => {
    const A = await actors({ riders: 1, restaurants: 2, customers: 4, capacity: 2 });
    const orders = await Promise.all(Array.from({ length: 8 }, (_, i) => readyOrder(A.customers[i % 4], A.restaurants[i % 2])));
    // Hammer the dispatcher for all orders at once, on top of what the worker is already doing.
    await Promise.all(orders.flatMap((o) => [dispatchOrder(o.id), dispatchOrder(o.id)]));
    const rider = await many<{ active_orders: number; reserved: number; capacity: number }>(pool, 'SELECT active_orders, reserved, capacity FROM riders WHERE id = $1', [A.riders[0].id]);
    expect(rider[0].active_orders + rider[0].reserved).toBeLessThanOrEqual(2);
    // Accept everything offered, as fast as possible, several times over.
    for (let round = 0; round < 3; round++) {
      const offers = await offersFor(A.riders[0]);
      await Promise.all(offers.flatMap((f) => [1, 2, 3].map(() => api('POST', `/api/riders/${A.riders[0].id}/offers/${f.offer_id}/accept`, { token: A.riders[0].token }))));
      await sleep(200);
    }
    const assigned = await many(pool, 'SELECT id FROM orders WHERE rider_id = $1', [A.riders[0].id]);
    expect(assigned.length).toBeLessThanOrEqual(2);
  });

  it('stays consistent when 12 riders race over 30 orders (G1 race test)', async () => {
    const near = freshArea();
    const A = await actors({ riders: 12, restaurants: 3, customers: 10, capacity: 2, near });
    const orders = await Promise.all(Array.from({ length: 30 }, (_, i) => readyOrder(A.customers[i % 10], A.restaurants[i % 3])));
    const ids = new Set(orders.map((o) => o.id));
    // Every rider greedily accepts whatever it is offered, with duplicate concurrent requests.
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      await Promise.all(
        A.riders.map(async (r) => {
          const offers = await offersFor(r);
          await Promise.all(offers.flatMap((f) => [1, 2].map(() => api('POST', `/api/riders/${r.id}/offers/${f.offer_id}/accept`, { token: r.token }))));
        }),
      );
      const done = await many(pool, 'SELECT count(*)::int AS n FROM orders WHERE id = ANY($1::uuid[]) AND rider_id IS NOT NULL', [[...ids]]);
      if (done[0].n >= 24) break; // 12 riders x capacity 2
      await sleep(150);
    }
    const perRider = await many<{ rider_id: string; n: number }>(pool, 'SELECT rider_id, count(*)::int AS n FROM orders WHERE id = ANY($1::uuid[]) AND rider_id IS NOT NULL GROUP BY rider_id', [[...ids]]);
    expect(perRider.reduce((s, r) => s + r.n, 0)).toBe(24);
    expect(Math.max(...perRider.map((r) => r.n))).toBeLessThanOrEqual(2);
    const doubled = await many(pool, `SELECT order_id FROM offers WHERE order_id = ANY($1::uuid[]) AND status = 'ACCEPTED' GROUP BY order_id HAVING count(*) > 1`, [[...ids]]);
    expect(doubled).toHaveLength(0);
  });

  it('rejects an accept after the 30 s window (3 s in tests) and moves the order to the next rider', async () => {
    const near = freshArea();
    const A = await actors({ riders: 2, restaurants: 1, customers: 1, near });
    const R = A.restaurants[0].location;
    await placeRiders(A.riders, [at(R, 200), at(R, 1500)]);
    const order = await readyOrder(A.customers[0], A.restaurants[0]);
    const first = await waitForOffer(A.riders[0], order.id);
    await sleep(3600);
    const late = await api('POST', `/api/riders/${A.riders[0].id}/offers/${first.offer_id}/accept`, { token: A.riders[0].token });
    expect(late.status).toBe(409);
    expect(['OFFER_EXPIRED', 'OFFER_NOT_PENDING']).toContain(late.body.error.code);
    const second = await waitForOffer(A.riders[1], order.id);
    expect(second.offer_id).not.toBe(first.offer_id);
    const ok = await api('POST', `/api/riders/${A.riders[1].id}/offers/${second.offer_id}/accept`, { token: A.riders[1].token });
    expect(ok.status).toBe(200);
    const r0 = await api('GET', `/api/riders/${A.riders[0].id}`, { token: A.riders[0].token });
    expect(r0.body).toMatchObject({ active_orders: 0, reserved: 0 });
  });

  it('expires the offer by database clock even if the timeout job has not run', async () => {
    const A = await actors({ riders: 1, restaurants: 1, customers: 1 });
    const order = await readyOrder(A.customers[0], A.restaurants[0]);
    const offer = await waitForOffer(A.riders[0], order.id);
    await pool.query(`UPDATE offers SET expires_at = now() - interval '1 second' WHERE id = $1`, [offer.offer_id]);
    const r = await api('POST', `/api/riders/${A.riders[0].id}/offers/${offer.offer_id}/accept`, { token: A.riders[0].token });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('OFFER_EXPIRED');
  });

  it('moves straight to the next rider on decline', async () => {
    const near = freshArea();
    const A = await actors({ riders: 2, restaurants: 1, customers: 1, near });
    const R = A.restaurants[0].location;
    await placeRiders(A.riders, [at(R, 100), at(R, 900)]);
    const order = await readyOrder(A.customers[0], A.restaurants[0]);
    const offer = await waitForOffer(A.riders[0], order.id);
    const d = await api('POST', `/api/riders/${A.riders[0].id}/offers/${offer.offer_id}/decline`, { token: A.riders[0].token, body: { reason: 'too far' } });
    expect(d.status).toBe(200);
    await waitForOffer(A.riders[1], order.id, 3000);
  });

  it('takes silent riders offline after 60 s and withdraws their offers', async () => {
    const near = freshArea();
    const A = await actors({ riders: 2, restaurants: 1, customers: 1, near });
    const R = A.restaurants[0].location;
    await placeRiders(A.riders, [at(R, 100), at(R, 900)]);
    const order = await readyOrder(A.customers[0], A.restaurants[0]);
    await waitForOffer(A.riders[0], order.id);
    await redis.zadd(K.seen, Date.now() - 61_000, A.riders[0].id); // pretend the last ping was 61 s ago
    const gone = await sweepOfflineRiders();
    expect(gone).toContain(A.riders[0].id);
    expect(await redis.zscore(K.geo, A.riders[0].id)).toBeNull();
    expect(await offersFor(A.riders[0])).toHaveLength(0);
    await waitForOffer(A.riders[1], order.id, 3000);
    const back = await ping(A.riders[0], R.lat, R.lng);
    expect(back.status).toBe(200);
    const state = await api('GET', `/api/riders/${A.riders[0].id}`, { token: A.riders[0].token });
    expect(state.body.online).toBe(true);
  });

  it('re-marks a pinging rider online if the offline sweep raced with their ping', async () => {
    const A = await actors({ riders: 1, restaurants: 0, customers: 0 });
    await pool.query('UPDATE riders SET online = false WHERE id = $1', [A.riders[0].id]); // the late sweeper write
    expect(await reconcilePresence()).toContain(A.riders[0].id);
    const r = await api('GET', `/api/riders/${A.riders[0].id}`, { token: A.riders[0].token });
    expect(r.body.online).toBe(true);
  });

  it('accepts with an empty JSON body (clients often send Content-Type without a body)', async () => {
    const A = await actors({ riders: 1, restaurants: 1, customers: 1 });
    const order = await readyOrder(A.customers[0], A.restaurants[0]);
    const offer = await waitForOffer(A.riders[0], order.id);
    const res = await fetch(`${BASE}/api/riders/${A.riders[0].id}/offers/${offer.offer_id}/accept`, {
      method: 'POST',
      headers: { authorization: `Bearer ${A.riders[0].token}`, 'content-type': 'application/json' },
    });
    expect(res.status).toBe(200);
    const bad = await fetch(`${BASE}/api/orders/${order.id}/status`, {
      method: 'POST',
      headers: { authorization: `Bearer ${A.customers[0].token}`, 'content-type': 'application/json' },
      body: '{not json',
    });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error.code).toBe('INVALID_JSON');
  });

  it('batches a second same-direction order onto the rider who already has one (bonus)', async () => {
    const near = freshArea();
    const A = await actors({ riders: 2, restaurants: 1, customers: 2, near });
    const R = A.restaurants[0].location;
    // Rider 0 at the restaurant, rider 1 is 1.8 km away. Both customers live 3 km north.
    await placeRiders(A.riders, [at(R, 0, 50), at(R, -1800)]);
    const first = await readyOrder(A.customers[0], A.restaurants[0], { delivery: at(R, 3000) });
    const o1 = await waitForOffer(A.riders[0], first.id);
    expect((await api('POST', `/api/riders/${A.riders[0].id}/offers/${o1.offer_id}/accept`, { token: A.riders[0].token })).status).toBe(200);
    const second = await readyOrder(A.customers[1], A.restaurants[0], { delivery: at(R, 3100, 80) });
    const o2 = await waitForOffer(A.riders[0], second.id);
    const row = await many<{ batched_with: string[] }>(pool, 'SELECT batched_with FROM offers WHERE id = $1', [o2.offer_id]);
    expect(row[0].batched_with).toEqual([first.id]);
    await api('POST', `/api/riders/${A.riders[0].id}/offers/${o2.offer_id}/accept`, { token: A.riders[0].token });
    const eta = await api('GET', `/api/orders/${second.id}`, { token: A.customers[1].token });
    expect(eta.body.eta.batched_with).toEqual([first.id]);
  });

  it('retries when nobody is free, then dispatches as soon as a rider frees up', async () => {
    const A = await actors({ riders: 1, restaurants: 1, customers: 2, capacity: 1 });
    const a = await readyOrder(A.customers[0], A.restaurants[0]);
    const offA = await waitForOffer(A.riders[0], a.id);
    await api('POST', `/api/riders/${A.riders[0].id}/offers/${offA.offer_id}/accept`, { token: A.riders[0].token });
    const b = await readyOrder(A.customers[1], A.restaurants[0]);
    await waitFor(async () => (await api('GET', `/api/orders/${b.id}`, { token: A.customers[1].token })).body.dispatch.state === 'NO_RIDERS');
    await api('POST', `/api/orders/${a.id}/status`, { token: A.riders[0].token, body: { status: 'PICKED_UP' } });
    await api('POST', `/api/orders/${a.id}/status`, { token: A.riders[0].token, body: { status: 'DELIVERED' } });
    await waitForOffer(A.riders[0], b.id, 5000);
  });
});
