import type { Eta } from '../tracking/eta.js';
import { allowedNext } from './state-machine.js';
import type { OfferRow, OrderRow } from './types.js';

const money = (cents: number) => Math.round(cents) / 100;
const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);

export function serializeOffer(o: OfferRow) {
  return {
    offer_id: o.id,
    order_id: o.order_id,
    rider_id: o.rider_id,
    status: o.status,
    attempt: o.attempt,
    expires_at: iso(o.expires_at),
    expires_in_s: Math.max(0, Math.round((new Date(o.expires_at).getTime() - Date.now()) / 1000)),
    distance_to_pickup_m: o.distance_m,
    pickup_eta_s: o.pickup_eta_s,
    batched_with: o.batched_with,
    surge_level: o.surge_level,
    created_at: iso(o.created_at),
  };
}

export function serializeOrder(o: OrderRow, extra: { eta?: Eta | null; offer?: OfferRow | null } = {}) {
  return {
    id: o.id,
    status: o.status,
    total: money(o.total_cents),
    currency: o.currency,
    subtotal: money(o.subtotal_cents),
    delivery_fee: money(o.delivery_fee_cents),
    surge_multiplier: Number(o.surge_multiplier),
    payment_status: o.payment_status,
    customer_id: o.customer_id,
    restaurant_id: o.restaurant_id,
    rider_id: o.rider_id,
    items: o.items.map((i) => ({
      menu_item_id: i.menu_item_id,
      name: i.name,
      quantity: i.quantity,
      unit_price: money(i.unit_price_cents),
      line_total: money(i.line_total_cents),
      price_source: i.price_source,
    })),
    pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
    dropoff: { lat: o.drop_lat, lng: o.drop_lng, address: o.drop_address },
    distance_m: o.distance_m,
    prep_minutes: o.prep_minutes,
    notes: o.notes,
    dispatch: {
      state: o.dispatch_state,
      attempts: o.dispatch_attempts,
      offer: extra.offer ? { offer_id: extra.offer.id, rider_id: extra.offer.rider_id, expires_at: iso(extra.offer.expires_at) } : null,
    },
    eta: extra.eta ?? null,
    promised_at: iso(o.promised_at),
    timestamps: {
      placed_at: iso(o.placed_at),
      paid_at: iso(o.paid_at),
      accepted_at: iso(o.accepted_at),
      ready_at: iso(o.ready_at),
      assigned_at: iso(o.assigned_at),
      picked_up_at: iso(o.picked_up_at),
      delivered_at: iso(o.delivered_at),
      cancelled_at: iso(o.cancelled_at),
    },
    cancellation: o.status === 'CANCELLED' ? { reason: o.cancel_reason, by: o.cancelled_by } : null,
    delay_reasons: o.delay_reasons ?? null,
    allowed_transitions: allowedNext(o.status),
    version: o.version,
    created_at: iso(o.placed_at),
    updated_at: iso(o.updated_at),
  };
}

export type OrderJson = ReturnType<typeof serializeOrder>;
