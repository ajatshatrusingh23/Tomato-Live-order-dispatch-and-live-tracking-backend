import type { Principal, Role } from '../../lib/auth.js';
import { AppError, badRequest, conflict, forbidden } from '../../lib/errors.js';

export const ORDER_STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];
export type Actor = Role | 'system';

export const TERMINAL: ReadonlySet<OrderStatus> = new Set(['DELIVERED', 'CANCELLED']);

/**
 * The whole state machine. A transition is legal only if it appears here, and only
 * for the listed actors. Cancellation rules:
 *   - customer: while PLACED or ACCEPTED (before the food is ready)
 *   - restaurant: until the order is picked up (PLACED, ACCEPTED, READY)
 *   - admin/ops: same window as the restaurant
 *   - nobody after PICKED_UP: the food is with the rider, so it gets delivered
 *   - system: unpaid orders whose payment failed
 */
const RULES: Record<OrderStatus, Partial<Record<OrderStatus, readonly Actor[]>>> = {
  PLACED: { ACCEPTED: ['restaurant', 'admin', 'system'], CANCELLED: ['customer', 'restaurant', 'admin', 'system'] },
  ACCEPTED: { READY: ['restaurant', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  READY: { PICKED_UP: ['rider', 'admin'], CANCELLED: ['restaurant', 'admin'] },
  PICKED_UP: { DELIVERED: ['rider', 'admin'] },
  DELIVERED: {},
  CANCELLED: {},
};

export function allowedNext(from: OrderStatus): OrderStatus[] {
  return Object.keys(RULES[from]) as OrderStatus[];
}

export function allowedActors(from: OrderStatus, to: OrderStatus): readonly Actor[] {
  return RULES[from][to] ?? [];
}

export function parseStatus(raw: unknown): OrderStatus {
  const s = typeof raw === 'string' ? raw.trim().toUpperCase().replace(/[\s-]+/g, '_') : '';
  const normalized = s === 'CANCELED' ? 'CANCELLED' : s === 'PICKEDUP' ? 'PICKED_UP' : s;
  if (!(ORDER_STATUSES as readonly string[]).includes(normalized)) {
    throw badRequest(`status must be one of ${ORDER_STATUSES.join(', ')}`, { field: 'status', received: raw ?? null });
  }
  return normalized as OrderStatus;
}

export interface TransitionSubject {
  id: string;
  status: OrderStatus;
  payment_status: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
}

export interface ActorRef {
  role: Actor;
  id?: string;
}

/** Throws unless `actor` may see/act on the order at all. */
export function assertParticipant(order: TransitionSubject, actor: ActorRef | Principal): void {
  const { role, id } = actor;
  if (role === 'admin' || role === 'system') return;
  const ok =
    (role === 'customer' && order.customer_id === id) ||
    (role === 'restaurant' && order.restaurant_id === id) ||
    (role === 'rider' && order.rider_id === id);
  if (!ok) throw forbidden('You are not a participant in this order', 'NOT_ORDER_PARTICIPANT');
}

/**
 * Validates a transition. Returns 'noop' when the order is already in the requested status
 * (so client retries are safe), otherwise returns nothing or throws a typed error.
 */
export function checkTransition(order: TransitionSubject, to: OrderStatus, actor: ActorRef): 'noop' | void {
  const from = order.status;
  if (from === to) return 'noop';
  if (TERMINAL.has(from)) {
    throw conflict('ILLEGAL_TRANSITION', `Order is ${from}; no further transitions are possible`, { from, to, allowed: [] });
  }
  const actors = RULES[from][to];
  if (!actors) {
    throw conflict('ILLEGAL_TRANSITION', `Cannot move an order from ${from} to ${to}`, { from, to, allowed: allowedNext(from) });
  }
  if (!actors.includes(actor.role)) {
    throw forbidden(`A ${actor.role} cannot move an order from ${from} to ${to}`, 'TRANSITION_NOT_ALLOWED_FOR_ROLE', {
      from,
      to,
      role: actor.role,
      allowed_roles: actors,
    });
  }
  if (to === 'ACCEPTED' && order.payment_status !== 'PAID') {
    throw conflict('PAYMENT_REQUIRED', 'Order cannot be accepted until payment has succeeded', {
      payment_status: order.payment_status,
    });
  }
  if (to === 'PICKED_UP') {
    if (!order.rider_id) throw conflict('RIDER_NOT_ASSIGNED', 'No rider has accepted this order yet');
    if (actor.role === 'rider' && actor.id !== order.rider_id) {
      throw forbidden('Only the assigned rider can pick up this order', 'NOT_ASSIGNED_RIDER');
    }
  }
  if (to === 'DELIVERED' && actor.role === 'rider' && actor.id !== order.rider_id) {
    throw forbidden('Only the assigned rider can deliver this order', 'NOT_ASSIGNED_RIDER');
  }
}

export function isAppError(e: unknown): e is AppError {
  return e instanceof AppError;
}
