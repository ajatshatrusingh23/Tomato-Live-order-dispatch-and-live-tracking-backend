import { createHash, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { config } from '../../config.js';
import { isUuid, one, tx } from '../../infra/db.js';
import { AppError, badRequest, conflict, notFound } from '../../lib/errors.js';
import { type Effects, applyTransition, lockOrder, logEvent, newEffects, runEffects } from '../orders/service.js';
import type { OrderRow } from '../orders/types.js';
import { verifySignature } from './signature.js';

interface WebhookEvent {
  id: string;
  type: string;
  data: { order_id?: unknown; amount?: unknown; [k: string]: unknown };
}

export type WebhookOutcome =
  | 'paid_and_accepted'
  | 'paid'
  | 'already_paid'
  | 'amount_mismatch'
  | 'refund_issued'
  | 'payment_failed'
  | 'ignored';

export interface WebhookResult {
  received: true;
  event_id: string;
  duplicate: boolean;
  outcome: string;
  order?: { id: string; status: string; payment_status: string };
}

function parseEvent(raw: Buffer): WebhookEvent {
  let body: unknown;
  try {
    body = JSON.parse(raw.toString('utf8'));
  } catch {
    throw badRequest('Webhook body is not valid JSON');
  }
  const e = body as Partial<WebhookEvent>;
  const issues: Array<{ field: string; message: string }> = [];
  if (typeof e?.id !== 'string' || !e.id || e.id.length > 255) issues.push({ field: 'id', message: 'must be a non-empty string' });
  if (typeof e?.type !== 'string' || !e.type) issues.push({ field: 'type', message: 'must be a non-empty string' });
  if (typeof e?.data !== 'object' || e.data === null) issues.push({ field: 'data', message: 'must be an object' });
  if (issues.length) throw badRequest('Invalid webhook event', issues);
  return e as WebhookEvent;
}

/** Amount may arrive in major units (499.5) or minor units (49950); both are matched against the order total. */
function amountMatches(amount: unknown, totalCents: number): boolean {
  const n = typeof amount === 'string' ? Number(amount) : amount;
  if (typeof n !== 'number' || !Number.isFinite(n)) return false;
  return Math.round(n * 100) === totalCents || (Number.isInteger(n) && n === totalCents);
}

async function applyEvent(c: pg.PoolClient, e: WebhookEvent, effects: Effects): Promise<{ outcome: WebhookOutcome; order?: OrderRow }> {
  if (e.type !== 'payment.succeeded' && e.type !== 'payment.failed') return { outcome: 'ignored' };
  const orderId = e.data.order_id;
  if (!isUuid(orderId)) throw notFound('Order');
  const order = await lockOrder(c, orderId);
  const amountCents = Math.round(Number(e.data.amount ?? 0) * 100) || 0;
  const record = (status: string) =>
    c.query('INSERT INTO payments (id, order_id, provider_event_id, amount_cents, status) VALUES ($1, $2, $3, $4, $5)', [
      randomUUID(), order.id, e.id, amountCents, status,
    ]);
  const system = { role: 'system' as const };

  if (e.type === 'payment.failed') {
    if (order.payment_status !== 'PENDING') return { outcome: 'ignored', order };
    await record('FAILED');
    let updated = (await one<OrderRow>(c, `UPDATE orders SET payment_status = 'FAILED' WHERE id = $1 RETURNING *`, [order.id]))!;
    await logEvent(c, order.id, 'PAYMENT_FAILED', system, { event_id: e.id });
    if (updated.status === 'PLACED') updated = (await applyTransition(c, updated, 'CANCELLED', system, effects, 'payment_failed')).order;
    else effects.changed.push({ order: updated, from: order.status, type: 'PAYMENT_FAILED' });
    return { outcome: 'payment_failed', order: updated };
  }

  if (!amountMatches(e.data.amount, order.total_cents)) {
    await record('AMOUNT_MISMATCH');
    await logEvent(c, order.id, 'PAYMENT_AMOUNT_MISMATCH', system, { event_id: e.id, amount: e.data.amount ?? null, expected: order.total_cents / 100 });
    return { outcome: 'amount_mismatch', order };
  }
  if (order.payment_status === 'PAID' || order.payment_status === 'REFUNDED') {
    await record('DUPLICATE'); // a second, distinct charge for the same order: flag for refund
    return { outcome: 'already_paid', order };
  }
  if (order.status === 'CANCELLED') {
    await record('REFUND_REQUIRED');
    const updated = (await one<OrderRow>(c, `UPDATE orders SET payment_status = 'REFUNDED', paid_at = now() WHERE id = $1 RETURNING *`, [order.id]))!;
    await logEvent(c, order.id, 'PAYMENT_REFUNDED', system, { event_id: e.id, reason: 'order_already_cancelled' });
    return { outcome: 'refund_issued', order: updated };
  }

  await record('SUCCEEDED');
  let updated = (await one<OrderRow>(c, `UPDATE orders SET payment_status = 'PAID', paid_at = now() WHERE id = $1 RETURNING *`, [order.id]))!;
  await logEvent(c, order.id, 'PAYMENT_SUCCEEDED', system, { event_id: e.id, amount_cents: amountCents });
  if (config.payments.autoAcceptOnPayment && updated.status === 'PLACED') {
    updated = (await applyTransition(c, updated, 'ACCEPTED', system, effects, 'payment_succeeded')).order;
    return { outcome: 'paid_and_accepted', order: updated };
  }
  effects.changed.push({ order: updated, from: order.status, type: 'PAYMENT_SUCCEEDED' });
  return { outcome: 'paid', order: updated };
}

/**
 * Webhook pipeline:
 *   1. verify signature over raw bytes + 5-minute timestamp window   -> 400/401 (forged, stale)
 *   2. record the exact signature; seeing it twice is a replay      -> 409 WEBHOOK_REPLAYED
 *   3. record the event id; a provider retry (re-signed) is a no-op -> 200 duplicate: true
 *   4. apply the business effect in the same transaction as 2 and 3, so a crash can't apply it twice
 */
export async function handleWebhook(raw: Buffer, signatureHeader: string | undefined): Promise<WebhookResult> {
  const v = verifySignature(raw, signatureHeader, config.payments.webhookSecret, config.payments.toleranceSec);
  if (!v.ok) throw new AppError(v.status, v.code, v.message);
  const event = parseEvent(raw);
  const fingerprint = createHash('sha256').update(`${v.t}.${v.v1}`).digest('hex');
  const effects = newEffects();

  type R = { kind: 'replay' } | { kind: 'duplicate'; outcome: string } | { kind: 'processed'; outcome: WebhookOutcome; order?: OrderRow };
  const r = await tx(async (c): Promise<R> => {
    const delivery = await one(
      c,
      `INSERT INTO webhook_deliveries (signature_hash, event_id, signed_at) VALUES ($1, $2, to_timestamp($3))
       ON CONFLICT DO NOTHING RETURNING 1`,
      [fingerprint, event.id, v.t],
    );
    if (!delivery) return { kind: 'replay' };
    const fresh = await one(
      c,
      `INSERT INTO webhook_events (event_id, type, order_id, payload, outcome) VALUES ($1, $2, $3, $4, 'processing')
       ON CONFLICT (event_id) DO NOTHING RETURNING 1`,
      [event.id, event.type, isUuid(event.data.order_id) ? event.data.order_id : null, raw.toString('utf8')],
    );
    if (!fresh) {
      const prev = await one<{ outcome: string }>(c, 'SELECT outcome FROM webhook_events WHERE event_id = $1', [event.id]);
      return { kind: 'duplicate', outcome: prev?.outcome ?? 'unknown' };
    }
    const applied = await applyEvent(c, event, effects);
    await c.query('UPDATE webhook_events SET outcome = $2 WHERE event_id = $1', [event.id, applied.outcome]);
    return { kind: 'processed', ...applied };
  });

  if (r.kind === 'replay') {
    throw conflict('WEBHOOK_REPLAYED', 'This exact signed delivery was already received; replay rejected', { event_id: event.id });
  }
  if (r.kind === 'duplicate') return { received: true, event_id: event.id, duplicate: true, outcome: r.outcome };
  await runEffects(effects);
  return {
    received: true,
    event_id: event.id,
    duplicate: false,
    outcome: r.outcome,
    ...(r.order ? { order: { id: r.order.id, status: r.order.status, payment_status: r.order.payment_status } } : {}),
  };
}
