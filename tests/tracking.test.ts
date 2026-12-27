import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { stepTowards } from '../src/lib/geo.js';
import { BASE, actors, api, freshArea, ping, readyOrder, startServer, waitForOffer } from './helpers.js';

let server: Awaited<ReturnType<typeof startServer>>;
beforeAll(async () => {
  server = await startServer();
});
afterAll(() => server.close());

interface Ev {
  event: string;
  data: any;
}

async function subscribe(path: string, token: string) {
  const ctrl = new AbortController();
  const res = await fetch(`${BASE}${path}?access_token=${token}`, { signal: ctrl.signal, headers: { accept: 'text/event-stream' } });
  const events: Ev[] = [];
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = '';
  void (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i: number;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const ev = /^event: (.+)$/m.exec(chunk)?.[1];
          const data = /^data: (.+)$/m.exec(chunk)?.[1];
          if (ev && data) events.push({ event: ev, data: JSON.parse(data) });
        }
      }
    } catch {
      /* aborted */
    }
  })();
  const next = async (pred: (e: Ev) => boolean, timeoutMs = 5000) => {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const hit = events.find(pred);
      if (hit) return hit;
      if (Date.now() > end) throw new Error(`no matching event; got ${events.map((e) => e.event).join(',')}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  return { res, events, next, close: () => ctrl.abort() };
}

describe('live tracking (SSE)', () => {
  it('rejects other customers before opening the stream', async () => {
    const A = await actors({ riders: 0, restaurants: 1, customers: 2 });
    const order = await readyOrder(A.customers[0], A.restaurants[0]);
    const r = await api('GET', `/api/orders/${order.id}/track?access_token=${A.customers[1].token}`);
    expect(r.status).toBe(403);
  });

  it('streams status, assignment, rider location and a falling ETA, then ends on delivery', async () => {
    const near = freshArea();
    const A = await actors({ riders: 1, restaurants: 1, customers: 1, near });
    const R = A.restaurants[0].location;
    const drop = { lat: R.lat + 0.025, lng: R.lng }; // ~2.8 km north
    await ping(A.riders[0], R.lat - 0.005, R.lng);
    const order = await readyOrder(A.customers[0], A.restaurants[0], { delivery: drop });

    const s = await subscribe(`/api/orders/${order.id}/track`, A.customers[0].token);
    expect(s.res.headers.get('content-type')).toMatch(/text\/event-stream/);
    const snap = await s.next((e) => e.event === 'snapshot');
    expect(snap.data).toMatchObject({ order_id: order.id, status: 'READY' });

    const offer = await waitForOffer(A.riders[0], order.id);
    await api('POST', `/api/riders/${A.riders[0].id}/offers/${offer.offer_id}/accept`, { token: A.riders[0].token });
    await s.next((e) => e.event === 'assigned' && e.data.rider_id === A.riders[0].id);

    await ping(A.riders[0], R.lat, R.lng);
    await api('POST', `/api/orders/${order.id}/status`, { token: A.riders[0].token, body: { status: 'PICKED_UP' } });
    await s.next((e) => e.event === 'status' && e.data.status === 'PICKED_UP');

    // Drive towards the customer; every ping should produce a location event with a shrinking ETA.
    let pos = { lat: R.lat, lng: R.lng };
    const etas: number[] = [];
    for (let i = 0; i < 5; i++) {
      pos = stepTowards(pos, drop, 450);
      const before = s.events.length;
      await ping(A.riders[0], pos.lat, pos.lng, { speed: 7 });
      const ev = await s.next((e) => e.event === 'location' && s.events.indexOf(e) >= before);
      expect(ev.data).toMatchObject({ order_id: order.id, lat: pos.lat, lng: pos.lng, eta: { stage: 'on_the_way' } });
      etas.push(ev.data.eta.seconds);
    }
    for (let i = 1; i < etas.length; i++) expect(etas[i]).toBeLessThan(etas[i - 1]);
    // remaining ~0.6 km at 7 m/s with road factor + handover: a few minutes, not zero, not an hour
    expect(etas[etas.length - 1]).toBeGreaterThan(60);
    expect(etas[etas.length - 1]).toBeLessThan(600);

    await api('POST', `/api/orders/${order.id}/status`, { token: A.riders[0].token, body: { status: 'DELIVERED' } });
    await s.next((e) => e.event === 'end' && e.data.status === 'DELIVERED');
    s.close();
  });

  it('exposes the same ETA over JSON for polling clients', async () => {
    const A = await actors({ riders: 0, restaurants: 1, customers: 1 });
    const order = await readyOrder(A.customers[0], A.restaurants[0]);
    const r = await api('GET', `/api/orders/${order.id}/eta`, { token: A.customers[0].token });
    expect(r.body).toMatchObject({ status: 'READY', rider: null, eta: { stage: 'finding_rider' } });
    expect(r.body.eta.seconds).toBeGreaterThan(0);
  });
});
