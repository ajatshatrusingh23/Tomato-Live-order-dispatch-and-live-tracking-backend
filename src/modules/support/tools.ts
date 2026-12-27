import type Anthropic from '@anthropic-ai/sdk';
import { isUuid, many, pool } from '../../infra/db.js';
import { K, redis } from '../../infra/redis.js';
import type { Principal } from '../../lib/auth.js';
import { AppError } from '../../lib/errors.js';
import { haversineM } from '../../lib/geo.js';
import { getVisibleOrder } from '../orders/service.js';
import type { OrderRow } from '../orders/types.js';
import { getRiderLocation } from '../riders/location.js';
import { toContext } from '../tracking/context.js';
import { etaFor } from '../tracking/eta.js';
import { diagnoseOrder } from './delay.js';

/*
 * The support agent can only learn about an order through these functions. They read live data,
 * they are scoped to the caller (a customer only sees their own orders), and their outputs are
 * the only facts the answer is allowed to contain.
 */

export function statusMeaning(o: Pick<OrderRow, 'status' | 'payment_status' | 'rider_id'>): string {
  switch (o.status) {
    case 'PLACED':
      return o.payment_status === 'PAID' ? 'Paid; waiting for the restaurant to accept' : 'Placed; waiting for payment confirmation';
    case 'ACCEPTED':
      return 'The restaurant accepted the order and is preparing the food';
    case 'READY':
      return o.rider_id ? 'Food is ready; the assigned rider is heading to the restaurant to collect it' : 'Food is ready; we are assigning a delivery rider';
    case 'PICKED_UP':
      return 'The rider has collected the order and is on the way to you';
    case 'DELIVERED':
      return 'The order has been delivered';
    case 'CANCELLED':
      return 'The order was cancelled';
  }
}

const orderIdSchema = {
  type: 'object' as const,
  properties: { order_id: { type: 'string', description: 'The order UUID' } },
  required: ['order_id'],
  additionalProperties: false,
};

export const TOOL_DEFS: Anthropic.Beta.BetaTool[] = [
  {
    name: 'list_my_orders',
    description: "List the customer's most recent orders with their current status. Use when no order id is known.",
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_order_status',
    description: 'Current status of one order straight from the order database: status code, plain-language meaning, payment, whether a rider is assigned, items, total, promised delivery time and status timestamps.',
    input_schema: orderIdSchema,
  },
  {
    name: 'get_live_tracking',
    description: "Live rider position, distance remaining and the current ETA for an order. Returns rider: null if no rider is assigned yet.",
    input_schema: orderIdSchema,
  },
  {
    name: 'diagnose_delay',
    description: 'Whether the order is late against the time promised at checkout, by how much, and the classified causes with the evidence behind each. Call this for any "why is it late / taking so long" question.',
    input_schema: orderIdSchema,
  },
  {
    name: 'get_order_timeline',
    description: 'Chronological event log for an order: status changes, payment events, rider offers sent/expired/accepted.',
    input_schema: orderIdSchema,
  },
];

export class ToolError extends Error {}

async function visible(p: Principal, input: Record<string, unknown>): Promise<OrderRow> {
  const id = input.order_id;
  if (!isUuid(id)) throw new ToolError('order_id must be an order UUID');
  try {
    return (await getVisibleOrder(p, id)).order;
  } catch (err) {
    if (err instanceof AppError) throw new ToolError(err.status === 403 ? 'This order belongs to a different account' : 'No order with that id exists');
    throw err;
  }
}

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);

export async function runTool(p: Principal, name: string, input: Record<string, unknown>): Promise<unknown> {
  switch (name) {
    case 'list_my_orders': {
      const where = p.role === 'admin' ? '' : p.role === 'customer' ? 'WHERE customer_id = $1' : p.role === 'restaurant' ? 'WHERE restaurant_id = $1' : 'WHERE rider_id = $1';
      const rows = await many<OrderRow>(pool, `SELECT * FROM orders ${where} ORDER BY placed_at DESC LIMIT 5`, p.role === 'admin' ? [] : [p.id]);
      return {
        orders: rows.map((o) => ({ order_id: o.id, status: o.status, meaning: statusMeaning(o), placed_at: iso(o.placed_at), total: o.total_cents / 100 })),
      };
    }
    case 'get_order_status': {
      const o = await visible(p, input);
      return {
        order_id: o.id,
        status: o.status,
        meaning: statusMeaning(o),
        payment_status: o.payment_status,
        rider_assigned: Boolean(o.rider_id),
        dispatch_state: o.dispatch_state,
        items: o.items.map((i) => `${i.quantity} x ${i.name}`),
        total: o.total_cents / 100,
        currency: o.currency,
        promised_delivery_at: iso(o.promised_at),
        placed_at: iso(o.placed_at),
        accepted_at: iso(o.accepted_at),
        ready_at: iso(o.ready_at),
        rider_assigned_at: iso(o.assigned_at),
        picked_up_at: iso(o.picked_up_at),
        delivered_at: iso(o.delivered_at),
        cancelled_at: iso(o.cancelled_at),
        cancel_reason: o.cancel_reason,
      };
    }
    case 'get_live_tracking': {
      const o = await visible(p, input);
      const eta = o.status === 'DELIVERED' || o.status === 'CANCELLED' ? null : await etaFor(toContext(o), { persist: false });
      let rider = null;
      if (o.rider_id) {
        const [loc, seen] = await Promise.all([getRiderLocation(o.rider_id), redis.zscore(K.seen, o.rider_id)]);
        const target = o.status === 'READY' ? { lat: o.pickup_lat, lng: o.pickup_lng } : { lat: o.drop_lat, lng: o.drop_lng };
        rider = {
          online: seen != null,
          last_location_update_seconds_ago: loc ? Math.round((Date.now() - loc.ts) / 1000) : null,
          heading_to: o.status === 'READY' ? 'restaurant' : 'customer',
          distance_to_next_stop_m: loc ? Math.round(haversineM(loc, target)) : null,
          location: loc ? { lat: loc.lat, lng: loc.lng } : null,
        };
      }
      return {
        order_id: o.id,
        status: o.status,
        meaning: statusMeaning(o),
        rider,
        eta: eta && { minutes: eta.minutes, arrives_at: eta.at, stage: eta.stage, late_by_minutes: Math.round(eta.late_by_seconds / 60), batched_with_other_orders: eta.batched_with.length },
      };
    }
    case 'diagnose_delay': {
      const o = await visible(p, input);
      return diagnoseOrder(o);
    }
    case 'get_order_timeline': {
      const o = await visible(p, input);
      const ev = await many<{ type: string; from_status: string | null; to_status: string | null; actor_role: string | null; data: Record<string, unknown>; created_at: Date }>(
        pool,
        'SELECT type, from_status, to_status, actor_role, data, created_at FROM order_events WHERE order_id = $1 ORDER BY id LIMIT 60',
        [o.id],
      );
      return {
        order_id: o.id,
        status: o.status,
        events: ev.map((e) => ({
          at: iso(e.created_at),
          type: e.type,
          ...(e.to_status ? { from: e.from_status, to: e.to_status } : {}),
          by: e.actor_role,
          ...(e.data?.reason ? { reason: e.data.reason } : {}),
        })),
      };
    }
    default:
      throw new ToolError(`Unknown tool ${name}`);
  }
}

export interface ToolCallTrace {
  name: string;
  input: Record<string, unknown>;
  ok: boolean;
  output: unknown;
}

export async function tracedTool(p: Principal, trace: ToolCallTrace[], name: string, input: Record<string, unknown>) {
  try {
    const output = await runTool(p, name, input);
    trace.push({ name, input, ok: true, output });
    return { ok: true as const, output };
  } catch (err) {
    if (!(err instanceof ToolError)) throw err;
    const output = { error: err.message };
    trace.push({ name, input, ok: false, output });
    return { ok: false as const, output };
  }
}
