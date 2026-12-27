import { describe, expect, it } from 'vitest';
import { type DelayInputs, classifyDelay } from '../src/modules/support/delay.js';
import { checkGrounding } from '../src/modules/support/claude-agent.js';
import { detectIntent } from '../src/modules/support/rules-agent.js';
import { insertionCost, planRoute } from '../src/modules/dispatch/routing.js';
import { classifySurge } from '../src/modules/dispatch/surge.js';
import { normalizeOrderInput, requestHash } from '../src/modules/orders/input.js';
import { ORDER_STATUSES, type OrderStatus, allowedNext, checkTransition, parseStatus } from '../src/modules/orders/state-machine.js';
import type { OrderRow } from '../src/modules/orders/types.js';
import { parseSignatureHeader, signPayload, verifySignature } from '../src/modules/payments/signature.js';
import { computeEta } from '../src/modules/tracking/eta.js';
import type { TrackingContext } from '../src/modules/tracking/context.js';
import { stepTowards } from '../src/lib/geo.js';
import { AppError } from '../src/lib/errors.js';

const base = { id: 'o1', customer_id: 'c1', restaurant_id: 'r1', rider_id: null as string | null, payment_status: 'PAID' };
const codeOf = (fn: () => unknown) => {
  try {
    fn();
    return 'OK';
  } catch (e) {
    return (e as AppError).code;
  }
};

describe('order state machine', () => {
  it('allows exactly the happy path and cancellations', () => {
    expect(allowedNext('PLACED')).toEqual(['ACCEPTED', 'CANCELLED']);
    expect(allowedNext('ACCEPTED')).toEqual(['READY', 'CANCELLED']);
    expect(allowedNext('READY')).toEqual(['PICKED_UP', 'CANCELLED']);
    expect(allowedNext('PICKED_UP')).toEqual(['DELIVERED']);
    expect(allowedNext('DELIVERED')).toEqual([]);
    expect(allowedNext('CANCELLED')).toEqual([]);
  });

  it('rejects every transition not on the list, from every state', () => {
    const legal: Record<string, OrderStatus[]> = {
      PLACED: ['ACCEPTED', 'CANCELLED'],
      ACCEPTED: ['READY', 'CANCELLED'],
      READY: ['PICKED_UP', 'CANCELLED'],
      PICKED_UP: ['DELIVERED'],
      DELIVERED: [],
      CANCELLED: [],
    };
    for (const from of ORDER_STATUSES) {
      for (const to of ORDER_STATUSES) {
        if (from === to || legal[from].includes(to)) continue;
        expect(codeOf(() => checkTransition({ ...base, status: from, rider_id: 'x' }, to, { role: 'admin' })), `${from}->${to}`).toBe('ILLEGAL_TRANSITION');
      }
    }
  });

  it('enforces roles, payment and rider guards', () => {
    expect(codeOf(() => checkTransition({ ...base, status: 'ACCEPTED' }, 'READY', { role: 'customer', id: 'c1' }))).toBe('TRANSITION_NOT_ALLOWED_FOR_ROLE');
    expect(codeOf(() => checkTransition({ ...base, status: 'PLACED', payment_status: 'PENDING' }, 'ACCEPTED', { role: 'restaurant', id: 'r1' }))).toBe('PAYMENT_REQUIRED');
    expect(codeOf(() => checkTransition({ ...base, status: 'READY' }, 'PICKED_UP', { role: 'rider', id: 'z' }))).toBe('RIDER_NOT_ASSIGNED');
    expect(codeOf(() => checkTransition({ ...base, status: 'READY', rider_id: 'r9' }, 'PICKED_UP', { role: 'rider', id: 'other' }))).toBe('NOT_ASSIGNED_RIDER');
    expect(codeOf(() => checkTransition({ ...base, status: 'READY', rider_id: 'r9' }, 'CANCELLED', { role: 'customer', id: 'c1' }))).toBe('TRANSITION_NOT_ALLOWED_FOR_ROLE');
    expect(codeOf(() => checkTransition({ ...base, status: 'PICKED_UP', rider_id: 'r9' }, 'CANCELLED', { role: 'admin' }))).toBe('ILLEGAL_TRANSITION');
    expect(checkTransition({ ...base, status: 'READY' }, 'READY', { role: 'restaurant' })).toBe('noop');
  });

  it('normalises status spellings', () => {
    expect(parseStatus('picked-up')).toBe('PICKED_UP');
    expect(parseStatus('canceled')).toBe('CANCELLED');
    expect(codeOf(() => parseStatus('SHIPPED'))).toBe('VALIDATION_ERROR');
  });
});

describe('webhook signatures', () => {
  const secret = 'whsec_aiopen_r2_test';
  const body = Buffer.from('{"id":"evt_1","type":"payment.succeeded","data":{"order_id":"x","amount":10}}');
  const now = 1_800_000_000;

  it('accepts a valid signature and rejects tampering, wrong secret, staleness and garbage', () => {
    const header = signPayload(secret, body, now);
    expect(verifySignature(body, header, secret, 300, now)).toMatchObject({ ok: true, t: now });
    expect(verifySignature(Buffer.from(body.toString().replace('10', '1000')), header, secret, 300, now)).toMatchObject({ ok: false, code: 'SIGNATURE_INVALID' });
    expect(verifySignature(body, signPayload('whsec_wrong', body, now), secret, 300, now)).toMatchObject({ ok: false, code: 'SIGNATURE_INVALID' });
    expect(verifySignature(body, header, secret, 300, now + 301)).toMatchObject({ ok: false, code: 'SIGNATURE_EXPIRED' });
    expect(verifySignature(body, 'v1=abc', secret, 300, now)).toMatchObject({ ok: false, code: 'SIGNATURE_MALFORMED' });
    expect(verifySignature(body, undefined, secret, 300, now)).toMatchObject({ ok: false, code: 'SIGNATURE_MALFORMED' });
  });

  it('accepts any matching v1 during secret rotation', () => {
    const good = signPayload(secret, body, now).split('v1=')[1];
    const header = `t=${now},v1=${'0'.repeat(64)},v1=${good}`;
    expect(parseSignatureHeader(header)?.v1).toHaveLength(2);
    expect(verifySignature(body, header, secret, 300, now).ok).toBe(true);
  });
});

describe('route planning and batching', () => {
  const R = { lat: 12.97, lng: 77.59 };
  it('always visits a pickup before its drop', () => {
    const plan = planRoute(R, [
      { id: 'a', pickedUp: false, pickup: R, drop: { lat: 12.99, lng: 77.59 } },
      { id: 'b', pickedUp: false, pickup: R, drop: { lat: 12.98, lng: 77.59 } },
    ], 5.5);
    const seen = new Set<string>();
    for (const s of plan.stops) {
      if (s.type === 'drop') expect(seen.has(s.orderId)).toBe(true);
      seen.add(s.orderId);
    }
    expect(plan.dropEta.b).toBeLessThan(plan.dropEta.a); // the nearer drop goes first
  });

  it('batches an order going the same way and refuses one that would wreck the first delivery', () => {
    const carrying = [{ id: 'a', pickedUp: false, pickup: R, drop: { lat: 13.0, lng: 77.59 } }];
    const sameWay = insertionCost(R, carrying, { id: 'n', pickedUp: false, pickup: R, drop: { lat: 12.995, lng: 77.592 } }, 5.5, 480);
    expect(sameWay.feasible).toBe(true);
    const opposite = insertionCost(R, carrying, { id: 'n', pickedUp: false, pickup: R, drop: { lat: 12.90, lng: 77.59 } }, 5.5, 480);
    expect(opposite.feasible).toBe(false);
  });
});

describe('ETA', () => {
  const ctx: TrackingContext = {
    id: 'o', status: 'PICKED_UP', payment_status: 'PAID', dispatch_state: 'ASSIGNED', customer_id: 'c', restaurant_id: 'r', rider_id: 'rd',
    pickup: { lat: 12.97, lng: 77.59 }, drop: { lat: 13.0, lng: 77.6 }, prep_minutes: 12, placed_at: 0, accepted_at: 0, ready_at: 0,
    assigned_at: 0, picked_up_at: 0, delivered_at: null, promised_at: Date.now() + 3_600_000,
  };

  it('counts down as the rider approaches and is plausible for the distance', () => {
    let pos = ctx.pickup;
    let last = Infinity;
    for (let i = 0; i < 8; i++) {
      const eta = computeEta(ctx, { ...pos, ts: Date.now(), speed: 6, heading: null }, []);
      expect(eta.seconds).toBeLessThan(last);
      last = eta.seconds;
      pos = stepTowards(pos, ctx.drop, 400);
    }
    // ~3.6 km straight line: road distance / 6 m/s plus a minute of handover, i.e. well under half an hour
    const start = computeEta(ctx, { ...ctx.pickup, ts: Date.now(), speed: 6, heading: null }, []);
    expect(start.seconds).toBeGreaterThan(600);
    expect(start.seconds).toBeLessThan(1500);
    expect(start.stage).toBe('on_the_way');
  });

  it('includes remaining prep time before the food is ready', () => {
    const now = Date.now();
    const preparing = computeEta({ ...ctx, status: 'ACCEPTED', rider_id: null, accepted_at: now }, null, [], now);
    const almostDone = computeEta({ ...ctx, status: 'ACCEPTED', rider_id: null, accepted_at: now - 11 * 60_000 }, null, [], now);
    expect(preparing.seconds - almostDone.seconds).toBeGreaterThan(10 * 60 - 5);
    expect(preparing.stage).toBe('preparing');
  });
});

describe('delay classifier', () => {
  const now = Date.now();
  const order = (patch: Partial<OrderRow>): OrderRow =>
    ({
      id: 'o', status: 'READY', payment_status: 'PAID', rider_id: null, prep_minutes: 12, distance_m: 3000, zone: 'z',
      placed_at: new Date(now - 50 * 60_000), paid_at: new Date(now - 50 * 60_000), accepted_at: new Date(now - 49 * 60_000),
      ready_at: new Date(now - 20 * 60_000), assigned_at: null, picked_up_at: null, delivered_at: null, promised_at: new Date(now - 5 * 60_000),
      ...patch,
    }) as OrderRow;
  const inputs = (o: OrderRow, extra: Partial<DelayInputs> = {}): DelayInputs => ({ order: o, offers: [], eta: null, surge: null, riderLastSeenMs: null, trail: [], now, ...extra });

  it('blames the kitchen when prep ran long', () => {
    const d = classifyDelay(inputs(order({})));
    expect(d.is_late).toBe(true);
    expect(d.reasons.map((r) => r.code)).toContain('KITCHEN_DELAY');
    expect(d.primary?.code).toBe('NO_RIDER_AVAILABLE'); // 20 min waiting beats 17 min over prep
  });

  it('distinguishes "no rider" from "riders ignored the offer"', () => {
    const offers = [{ status: 'EXPIRED' }, { status: 'EXPIRED' }, { status: 'DECLINED' }] as DelayInputs['offers'];
    const d = classifyDelay(inputs(order({ accepted_at: new Date(now - 33 * 60_000) }), { offers }));
    expect(d.primary?.code).toBe('OFFERS_NOT_ACCEPTED');
    expect(d.primary?.evidence).toMatch(/3 rider offer/);
  });

  it('reports on-time orders as not late', () => {
    const d = classifyDelay(inputs(order({ status: 'ACCEPTED', accepted_at: new Date(now - 60_000), ready_at: null, promised_at: new Date(now + 30 * 60_000) })));
    expect(d.is_late).toBe(false);
    expect(d.primary).toBeNull();
  });
});

describe('support grounding guard', () => {
  const trace = [
    { name: 'get_order_status', input: {}, ok: true, output: { status: 'READY' } },
    { name: 'get_live_tracking', input: {}, ok: true, output: { status: 'READY', eta: { minutes: 14 } } },
  ];
  it('passes an answer that matches the tools', () => {
    expect(checkGrounding({ answer: 'Your food is ready (status: READY), about 14 min away.', status_code: 'READY', eta_minutes: 14 }, trace).ok).toBe(true);
  });
  it('rejects an invented status, a contradictory status in the text, or a made-up ETA', () => {
    expect(checkGrounding({ answer: 'On the way!', status_code: 'PICKED_UP', eta_minutes: 14 }, trace).ok).toBe(false);
    expect(checkGrounding({ answer: 'It is READY, actually DELIVERED', status_code: 'READY', eta_minutes: -1 }, trace).ok).toBe(false);
    expect(checkGrounding({ answer: 'Ready (status: READY)', status_code: 'READY', eta_minutes: 2 }, trace).ok).toBe(false);
    expect(checkGrounding({ answer: 'Delivered', status_code: 'DELIVERED', eta_minutes: -1 }, []).ok).toBe(false);
  });
  it('detects intents', () => {
    expect(detectIntent('Where is my order?')).toBe('where_is_order');
    expect(detectIntent('why is it so late??')).toBe('why_late');
    expect(detectIntent('can I cancel')).toBe('cancel');
  });
});

describe('order input normalisation', () => {
  it('accepts common aliases', () => {
    const n = normalizeOrderInput({ restaurantId: 'r', items: [{ item_id: 'pizza', qty: '2', unit_price: 199 }], dropoff: { latitude: 12.9, longitude: 77.6 } });
    expect(n).toMatchObject({ restaurantId: 'r', items: [{ ref: 'pizza', quantity: 2, priceCents: 19900 }], drop: { lat: 12.9, lng: 77.6 } });
  });
  it('lists every problem in one validation error', () => {
    try {
      normalizeOrderInput({ items: [{ name: 'x', quantity: 0 }], delivery: { lat: 200, lng: 0 } });
      throw new Error('should fail');
    } catch (e) {
      const err = e as AppError;
      expect(err.code).toBe('VALIDATION_ERROR');
      expect((err.details as Array<{ field: string }>).map((d) => d.field)).toEqual(['restaurant_id', 'items[0].quantity', 'delivery']);
    }
  });
  it('hashes bodies canonically', () => {
    expect(requestHash({ a: 1, b: [1, { c: 2, d: 3 }] })).toBe(requestHash({ b: [1, { d: 3, c: 2 }], a: 1 }));
  });
});

describe('surge', () => {
  it('scales with demand per free rider', () => {
    expect(classifySurge(1, 10).level).toBe('NORMAL');
    expect(classifySurge(8, 8).level).toBe('BUSY');
    expect(classifySurge(10, 2)).toMatchObject({ level: 'SURGE', multiplier: 1.5 });
  });
});
