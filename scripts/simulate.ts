/**
 * Load + race simulator (G2).
 *
 *   npm run simulate -- --riders 100 --orders 200 --duration 60
 *   npm run simulate -- --base https://your-app.onrender.com --orders 300 --duration 120
 *
 * Creates actors through the eval hook, then runs a realistic day in fast-forward:
 *   - customers place orders (with idempotent retries), pay through a signed webhook
 *   - restaurants mark food READY after a short prep
 *   - riders move continuously, ping every --ping-ms, poll offers, and mostly accept
 *     (some ignore offers to force the 30 s timeout, some decline). Accepts are sent 1-3 times
 *     concurrently, and riders sometimes try to steal another rider's offer, to provoke races.
 *   - riders drive to the restaurant, pick up, drive to the customer, deliver
 * At the end it audits the run: zero double assignment, zero capacity violations, latencies.
 */
import { createHmac, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const args = Object.fromEntries(
  process.argv.slice(2).reduce<Array<[string, string]>>((acc, a, i, all) => {
    if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : 'true']);
    return acc;
  }, []),
);
const BASE = (args.base ?? process.env.BASE_URL ?? 'http://localhost:3000').replace(/\/$/, '');
const N_RIDERS = Number(args.riders ?? 100);
const N_ORDERS = Number(args.orders ?? 200);
const N_REST = Number(args.restaurants ?? 20);
const N_CUST = Number(args.customers ?? 150);
const DURATION_S = Number(args.duration ?? 60); // window over which orders are placed
const PING_MS = Number(args['ping-ms'] ?? 5000);
const SPEED = Number(args.speed ?? 60); // m/s of simulated travel (fast-forward so trips fit in minutes)
const CAPACITY = Number(args.capacity ?? 2);
const IGNORE = Number(args.ignore ?? 0.08);
const DECLINE = Number(args.decline ?? 0.05);
const SECRET = args.secret ?? process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const [nLat, nLng] = (args.near ?? '12.9716,77.5946').split(',').map(Number);
const SSE_SAMPLE = Number(args['sse-sample'] ?? 8);

type LatLng = { lat: number; lng: number };
const stats = {
  http: {} as Record<string, number>,
  pings: 0,
  acceptAttempts: 0,
  acceptWins: 0,
  acceptIdempotent: 0,
  acceptLate: 0,
  stealAttempts: 0,
  stealRejected: 0,
  declines: 0,
  ignored: 0,
  idempotentRetries: 0,
  idempotencyViolations: 0,
  clientCapacityViolations: 0,
  sseLatencyMs: [] as number[],
  sseEvents: 0,
};

async function call(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}, raw?: string) {
  const h: Record<string, string> = { ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  if (body !== undefined) h['content-type'] = 'application/json';
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(BASE + path, { method, headers: h, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
    } catch (err) {
      stats.http.network = (stats.http.network ?? 0) + 1;
      if (attempt < 3) {
        await sleep(200 * (attempt + 1));
        continue;
      }
      throw err;
    }
    const key = `${method} ${path.replace(/[0-9a-f-]{36}/g, ':id')} ${res.status}`;
    stats.http[key] = (stats.http[key] ?? 0) + 1;
    if (res.status === 429 && attempt < 5) {
      await sleep(Number(res.headers.get('retry-after') ?? 1) * 1000);
      continue;
    }
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }
    return { status: res.status, body: json, headers: res.headers };
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rand = (a: number, b: number) => a + Math.random() * (b - a);
const dist = (a: LatLng, b: LatLng) => {
  const R = 6_371_000;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos((a.lat * Math.PI) / 180) * Math.cos((b.lat * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};
const step = (from: LatLng, to: LatLng, m: number): LatLng => {
  const d = dist(from, to);
  if (d <= m) return { ...to };
  const f = m / d;
  return { lat: from.lat + (to.lat - from.lat) * f, lng: from.lng + (to.lng - from.lng) * f };
};
const pct = (xs: number[], p: number) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] * 1000) / 1000;
};

interface Job {
  orderId: string;
  pickup: LatLng;
  drop: LatLng;
  pickedUp: boolean;
}
interface SimRider {
  id: string;
  token: string;
  pos: LatLng;
  jobs: Job[];
  wander: LatLng;
  seen: Set<string>;
}

const orderMeta = new Map<string, { customerToken: string; readyAt?: number; assignedAt?: number; deliveredAt?: number; createdAt: number; riders: Set<string> }>();
let liveOffers: Array<{ riderId: string; offerId: string }> = [];
let stop = false;

async function riderLoop(r: SimRider) {
  let lastPing = 0;
  let lastTick = Date.now();
  while (!stop) {
    const now = Date.now();
    const dt = (now - lastTick) / 1000;
    lastTick = now;
    // Move towards the next stop: any pickup still to do, else the nearest drop, else wander.
    const pending = r.jobs.filter((j) => !j.pickedUp);
    const target = pending.length
      ? pending.sort((a, b) => dist(r.pos, a.pickup) - dist(r.pos, b.pickup))[0].pickup
      : r.jobs.length
        ? r.jobs.sort((a, b) => dist(r.pos, a.drop) - dist(r.pos, b.drop))[0].drop
        : r.wander;
    r.pos = step(r.pos, target, SPEED * dt);
    if (!r.jobs.length && dist(r.pos, r.wander) < 30) r.wander = { lat: nLat + rand(-0.025, 0.025), lng: nLng + rand(-0.025, 0.025) };

    if (now - lastPing >= PING_MS) {
      lastPing = now;
      await call('POST', `/api/riders/${r.id}/location`, r.token, { lat: r.pos.lat, lng: r.pos.lng, speed: Math.min(SPEED, 12) });
      stats.pings++;
    }

    for (const j of [...r.jobs]) {
      if (!j.pickedUp && dist(r.pos, j.pickup) < 40) {
        const res = await call('POST', `/api/orders/${j.orderId}/status`, r.token, { status: 'PICKED_UP' });
        if (res.status === 200) j.pickedUp = true;
        else if (res.status === 409 || res.status === 403) r.jobs = r.jobs.filter((x) => x !== j); // cancelled meanwhile
      } else if (j.pickedUp && dist(r.pos, j.drop) < 40) {
        const res = await call('POST', `/api/orders/${j.orderId}/status`, r.token, { status: 'DELIVERED' });
        if (res.status === 200) {
          const m = orderMeta.get(j.orderId);
          if (m) m.deliveredAt = Date.now();
        }
        r.jobs = r.jobs.filter((x) => x !== j);
      }
    }

    const offers = await call('GET', `/api/riders/${r.id}/offers`, r.token);
    for (const o of (offers.body?.offers ?? []) as Array<{ offer_id: string; order_id: string; pickup: LatLng; dropoff: LatLng }>) {
      if (r.seen.has(o.offer_id)) continue;
      r.seen.add(o.offer_id);
      liveOffers.push({ riderId: r.id, offerId: o.offer_id });
      const roll = Math.random();
      if (roll < IGNORE) {
        stats.ignored++; // let it time out after 30 s
        continue;
      }
      if (roll < IGNORE + DECLINE) {
        stats.declines++;
        await call('POST', `/api/riders/${r.id}/offers/${o.offer_id}/decline`, r.token, { reason: 'sim' });
        continue;
      }
      await sleep(rand(100, 1500)); // human reaction time
      const copies = 1 + Math.floor(Math.random() * 3);
      stats.acceptAttempts += copies;
      const results = await Promise.all(Array.from({ length: copies }, () => call('POST', `/api/riders/${r.id}/offers/${o.offer_id}/accept`, r.token)));
      for (const res of results) {
        if (res.status === 200 && res.body.idempotent === false) {
          stats.acceptWins++;
          const m = orderMeta.get(o.order_id);
          if (m) {
            m.assignedAt = Date.now();
            m.riders.add(r.id);
          }
          r.jobs.push({ orderId: o.order_id, pickup: o.pickup, drop: o.dropoff, pickedUp: false });
          if (r.jobs.length > CAPACITY) stats.clientCapacityViolations++;
        } else if (res.status === 200) stats.acceptIdempotent++;
        else if (res.status === 409) stats.acceptLate++;
      }
    }

    // Occasionally try to accept someone else's offer: must be rejected.
    if (Math.random() < 0.02 && liveOffers.length) {
      const victim = liveOffers[Math.floor(Math.random() * liveOffers.length)];
      if (victim.riderId !== r.id) {
        stats.stealAttempts++;
        const res = await call('POST', `/api/riders/${r.id}/offers/${victim.offerId}/accept`, r.token);
        if (res.status === 404) stats.stealRejected++;
      }
    }
    if (liveOffers.length > 500) liveOffers = liveOffers.slice(-200);
    await sleep(1000);
  }
}

async function watchOrder(orderId: string, token: string) {
  const ctrl = new AbortController();
  try {
    const res = await fetch(`${BASE}/api/orders/${orderId}/track?access_token=${token}`, { signal: ctrl.signal });
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let buf = '';
    const timer = setTimeout(() => ctrl.abort(), (DURATION_S + 240) * 1000);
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
        if (!ev || !data) continue;
        stats.sseEvents++;
        if (ev === 'location') stats.sseLatencyMs.push(Date.now() - Date.parse(JSON.parse(data).recorded_at));
        if (ev === 'end') {
          clearTimeout(timer);
          ctrl.abort();
        }
      }
    }
  } catch {
    /* stream closed */
  }
}

async function main() {
  const t0 = Date.now();
  console.log(`simulating against ${BASE}: ${N_RIDERS} riders, ${N_ORDERS} orders over ${DURATION_S}s, ping every ${PING_MS}ms`);
  const a = await call('POST', '/api/eval/actors', undefined, {
    riders: N_RIDERS,
    restaurants: N_REST,
    customers: N_CUST,
    near: { lat: nLat, lng: nLng },
    rider_capacity: CAPACITY,
    admin: true,
  });
  if (a.status !== 201) throw new Error(`eval actors failed: ${a.status} ${JSON.stringify(a.body)}`);
  const { riders, restaurants, customers, admin } = a.body;
  const adminToken: string | undefined = admin?.token;
  const sim: SimRider[] = riders.map((r: { id: string; token: string; location: LatLng }) => ({
    id: r.id,
    token: r.token,
    pos: r.location ?? { lat: nLat + rand(-0.02, 0.02), lng: nLng + rand(-0.02, 0.02) },
    jobs: [],
    wander: { lat: nLat + rand(-0.025, 0.025), lng: nLng + rand(-0.025, 0.025) },
    seen: new Set(),
  }));
  const riderLoops = sim.map((r, i) => sleep((i * PING_MS) / N_RIDERS).then(() => riderLoop(r)));

  let created = 0;
  const orderIds: string[] = [];
  const placeOne = async (i: number) => {
    const c = customers[i % customers.length];
    const rest = restaurants[i % restaurants.length];
    const key = randomUUID();
    const body = { restaurant_id: rest.id, items: [{ name: ['Veg Burger', 'Masala Dosa', 'Paneer Tikka'][i % 3], quantity: 1 + (i % 2) }] };
    // Every 10th order is retried concurrently with the same key: must still be one order.
    const copies = i % 10 === 0 ? 3 : 1;
    const results = await Promise.all(Array.from({ length: copies }, () => call('POST', '/api/orders', c.token, body, { 'idempotency-key': key })));
    if (copies > 1) {
      stats.idempotentRetries += copies - 1;
      if (new Set(results.map((r) => r.body?.id)).size !== 1) stats.idempotencyViolations++;
    }
    const order = results[0].body;
    if (results[0].status !== 201) return;
    created++;
    orderIds.push(order.id);
    orderMeta.set(order.id, { customerToken: c.token, createdAt: Date.now(), riders: new Set() });
    if (orderIds.length <= SSE_SAMPLE) void watchOrder(order.id, c.token);

    const event = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
    const t = Math.floor(Date.now() / 1000);
    const sig = createHmac('sha256', SECRET).update(`${t}.${event}`).digest('hex');
    await sleep(rand(100, 600));
    const paid = await call('POST', '/api/payments/webhook', undefined, undefined, { 'content-type': 'application/json', 'x-signature': `t=${t},v1=${sig}` }, event);
    if (paid.status !== 200) return;
    if (paid.body.order?.status !== 'ACCEPTED') await call('POST', `/api/orders/${order.id}/status`, rest.token, { status: 'ACCEPTED' });
    await sleep(rand(1000, 4000)); // prep, fast-forwarded
    const ready = await call('POST', `/api/orders/${order.id}/status`, rest.token, { status: 'READY' });
    if (ready.status === 200) orderMeta.get(order.id)!.readyAt = Date.now();
  };

  const placing: Promise<void>[] = [];
  const gap = (DURATION_S * 1000) / N_ORDERS;
  for (let i = 0; i < N_ORDERS; i++) {
    placing.push(placeOne(i).catch((e) => console.error('order flow failed', e.message)));
    await sleep(gap * rand(0.5, 1.5));
    if (i % 50 === 49) console.log(`  t+${Math.round((Date.now() - t0) / 1000)}s placed ${i + 1} orders`);
  }
  await Promise.all(placing);
  console.log(`  all ${created} orders placed at t+${Math.round((Date.now() - t0) / 1000)}s; waiting for deliveries...`);

  const deadline = Date.now() + Number(args.drain ?? 240) * 1000;
  for (;;) {
    const delivered = [...orderMeta.values()].filter((m) => m.deliveredAt).length;
    if (delivered >= created || Date.now() > deadline) break;
    await sleep(2000);
    if (Math.round((Date.now() - t0) / 1000) % 10 < 2) console.log(`  t+${Math.round((Date.now() - t0) / 1000)}s delivered ${delivered}/${created}`);
  }
  stop = true;
  await Promise.race([Promise.all(riderLoops), sleep(5000)]);

  // Audit: every order looked up again from the API.
  let doubleAssigned = 0;
  const statuses: Record<string, number> = {};
  for (const id of orderIds) {
    const m = orderMeta.get(id)!;
    const o = await call('GET', `/api/orders/${id}`, m.customerToken);
    statuses[o.body.status] = (statuses[o.body.status] ?? 0) + 1;
    if (m.riders.size > 1 || (o.body.rider_id && m.riders.size === 1 && !m.riders.has(o.body.rider_id))) doubleAssigned++;
  }
  const integrity = adminToken ? (await call('GET', '/api/ops/integrity', adminToken)).body : null;
  const metrics = adminToken ? (await call('GET', '/api/ops/metrics', adminToken)).body : null;
  const metas = [...orderMeta.values()];
  const readyToAssigned = metas.filter((m) => m.readyAt && m.assignedAt).map((m) => (m.assignedAt! - m.readyAt!) / 1000);
  const endToEnd = metas.filter((m) => m.deliveredAt).map((m) => (m.deliveredAt! - m.createdAt) / 1000);

  const report = {
    base: BASE,
    config: { riders: N_RIDERS, orders: N_ORDERS, restaurants: N_REST, customers: N_CUST, duration_s: DURATION_S, ping_ms: PING_MS, capacity: CAPACITY, ignore_rate: IGNORE, decline_rate: DECLINE },
    wall_clock_s: Math.round((Date.now() - t0) / 1000),
    orders: { created, by_status: statuses },
    safety: {
      double_assignments_client_view: doubleAssigned,
      client_capacity_violations: stats.clientCapacityViolations,
      idempotency_violations: stats.idempotencyViolations,
      server_integrity_ok: integrity?.ok ?? null,
      server_integrity_violations: integrity ? Object.fromEntries(integrity.checks.map((c: { name: string; violations: number }) => [c.name, c.violations])) : null,
    },
    races_injected: {
      accept_requests_sent: stats.acceptAttempts,
      accept_wins: stats.acceptWins,
      accept_idempotent_repeats: stats.acceptIdempotent,
      accept_rejected_409: stats.acceptLate,
      steal_attempts: stats.stealAttempts,
      steal_rejected_404: stats.stealRejected,
      idempotent_order_retries: stats.idempotentRetries,
      offers_ignored_to_force_timeout: stats.ignored,
      offers_declined: stats.declines,
    },
    latency_s: {
      ready_to_assigned_p50: pct(readyToAssigned, 50),
      ready_to_assigned_p95: pct(readyToAssigned, 95),
      order_to_delivered_p50: pct(endToEnd, 50),
      server_ready_to_first_offer_p50: metrics?.dispatch_latency_seconds?.ready_to_first_offer_p50_s ?? null,
      server_ready_to_first_offer_p95: metrics?.dispatch_latency_seconds?.ready_to_first_offer_p95_s ?? null,
    },
    realtime: { sse_events_received: stats.sseEvents, ping_to_sse_ms_p50: pct(stats.sseLatencyMs, 50), ping_to_sse_ms_p95: pct(stats.sseLatencyMs, 95) },
    pings_sent: stats.pings,
    http: stats.http,
    server_totals: integrity?.totals ?? null,
  };
  const file = args.out ?? 'sim-report.json';
  writeFileSync(file, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ orders: report.orders, safety: report.safety, latency_s: report.latency_s, realtime: report.realtime, races_injected: report.races_injected }, null, 2));
  console.log(`full report: ${file}`);
  const safe = doubleAssigned === 0 && stats.clientCapacityViolations === 0 && stats.idempotencyViolations === 0 && integrity?.ok !== false;
  process.exitCode = safe ? 0 : 1;
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
