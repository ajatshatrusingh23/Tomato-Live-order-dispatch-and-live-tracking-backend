import type { OrderStatus } from './state-machine.js';

export interface PricedItem {
  menu_item_id: string | null;
  name: string;
  quantity: number;
  unit_price_cents: number;
  line_total_cents: number;
  price_source: 'menu' | 'client' | 'default';
}

export interface OrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: 'PENDING' | 'PAID' | 'FAILED' | 'REFUNDED';
  dispatch_state: 'NOT_STARTED' | 'SEARCHING' | 'OFFERED' | 'ASSIGNED' | 'NO_RIDERS' | 'CANCELLED';
  dispatch_attempts: number;
  items: PricedItem[];
  subtotal_cents: number;
  delivery_fee_cents: number;
  surge_multiplier: number;
  total_cents: number;
  currency: string;
  pickup_lat: number;
  pickup_lng: number;
  drop_lat: number;
  drop_lng: number;
  drop_address: string | null;
  distance_m: number;
  zone: string;
  prep_minutes: number;
  notes: string | null;
  idempotency_key: string;
  request_hash: string;
  promised_at: Date;
  placed_at: Date;
  paid_at: Date | null;
  accepted_at: Date | null;
  ready_at: Date | null;
  assigned_at: Date | null;
  picked_up_at: Date | null;
  delivered_at: Date | null;
  cancelled_at: Date | null;
  cancel_reason: string | null;
  cancelled_by: string | null;
  delay_reasons: unknown;
  version: number;
  updated_at: Date;
}

export interface OfferRow {
  id: string;
  order_id: string;
  rider_id: string;
  status: 'PENDING' | 'ACCEPTED' | 'EXPIRED' | 'DECLINED' | 'CANCELLED';
  attempt: number;
  distance_m: number;
  pickup_eta_s: number;
  batched_with: string[];
  surge_level: string;
  created_at: Date;
  expires_at: Date;
  responded_at: Date | null;
}
