-- Tomato dispatch schema.
-- Postgres is the source of truth for orders, offers, rider load and payments.
-- Redis holds only derived / ephemeral state (locations, presence, queues, pub/sub).
-- Every invariant the brief cares about is enforced here, not just in application code.

CREATE TABLE users (
  id            uuid PRIMARY KEY,
  role          text NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  name          text NOT NULL,
  email         text UNIQUE,
  password_hash text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE restaurants (
  id           uuid PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  name         text NOT NULL,
  lat          double precision NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng          double precision NOT NULL CHECK (lng BETWEEN -180 AND 180),
  prep_minutes integer NOT NULL DEFAULT 12 CHECK (prep_minutes BETWEEN 1 AND 120),
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE menu_items (
  id            uuid PRIMARY KEY,
  restaurant_id uuid NOT NULL REFERENCES restaurants (id) ON DELETE CASCADE,
  name          text NOT NULL,
  price_cents   integer NOT NULL CHECK (price_cents > 0),
  available     boolean NOT NULL DEFAULT true
);
CREATE INDEX menu_items_restaurant ON menu_items (restaurant_id);

CREATE TABLE customers (
  id      uuid PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  name    text NOT NULL,
  lat     double precision CHECK (lat BETWEEN -90 AND 90),
  lng     double precision CHECK (lng BETWEEN -180 AND 180),
  address text
);

-- active_orders: orders assigned to the rider and not yet delivered/cancelled.
-- reserved:      PENDING offers holding a slot, so a rider can never be offered more than they can carry.
CREATE TABLE riders (
  id            uuid PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  name          text NOT NULL,
  capacity      integer NOT NULL DEFAULT 2 CHECK (capacity BETWEEN 1 AND 10),
  active_orders integer NOT NULL DEFAULT 0,
  reserved      integer NOT NULL DEFAULT 0,
  online        boolean NOT NULL DEFAULT false,
  last_seen_at  timestamptz,
  CONSTRAINT rider_load_non_negative CHECK (active_orders >= 0 AND reserved >= 0),
  -- The hard capacity guarantee: no code path can push a rider past capacity.
  CONSTRAINT rider_load_within_capacity CHECK (active_orders + reserved <= capacity)
);

CREATE TABLE orders (
  id                 uuid PRIMARY KEY,
  customer_id        uuid NOT NULL REFERENCES customers (id),
  restaurant_id      uuid NOT NULL REFERENCES restaurants (id),
  rider_id           uuid REFERENCES riders (id),
  status             text NOT NULL DEFAULT 'PLACED'
                     CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  payment_status     text NOT NULL DEFAULT 'PENDING'
                     CHECK (payment_status IN ('PENDING', 'PAID', 'FAILED', 'REFUNDED')),
  dispatch_state     text NOT NULL DEFAULT 'NOT_STARTED'
                     CHECK (dispatch_state IN ('NOT_STARTED', 'SEARCHING', 'OFFERED', 'ASSIGNED', 'NO_RIDERS', 'CANCELLED')),
  dispatch_attempts  integer NOT NULL DEFAULT 0,
  items              jsonb NOT NULL,
  subtotal_cents     integer NOT NULL CHECK (subtotal_cents > 0),
  delivery_fee_cents integer NOT NULL CHECK (delivery_fee_cents >= 0),
  surge_multiplier   numeric(4, 2) NOT NULL DEFAULT 1.00,
  total_cents        integer NOT NULL CHECK (total_cents > 0),
  currency           text NOT NULL DEFAULT 'INR',
  pickup_lat         double precision NOT NULL,
  pickup_lng         double precision NOT NULL,
  drop_lat           double precision NOT NULL,
  drop_lng           double precision NOT NULL,
  drop_address       text,
  distance_m         integer NOT NULL,
  zone               text NOT NULL,
  prep_minutes       integer NOT NULL DEFAULT 12,
  notes              text,
  idempotency_key    text NOT NULL,
  request_hash       text NOT NULL,
  promised_at        timestamptz NOT NULL,
  placed_at          timestamptz NOT NULL DEFAULT now(),
  paid_at            timestamptz,
  accepted_at        timestamptz,
  ready_at           timestamptz,
  assigned_at        timestamptz,
  picked_up_at       timestamptz,
  delivered_at       timestamptz,
  cancelled_at       timestamptz,
  cancel_reason      text,
  cancelled_by       text,
  delay_reasons      jsonb,
  version            integer NOT NULL DEFAULT 1,
  updated_at         timestamptz NOT NULL DEFAULT now(),
  -- Idempotent creation: one order per (customer, Idempotency-Key), even under concurrent retries.
  CONSTRAINT orders_idempotency UNIQUE (customer_id, idempotency_key),
  CONSTRAINT rider_needed_for_pickup CHECK (status NOT IN ('PICKED_UP', 'DELIVERED') OR rider_id IS NOT NULL),
  -- "Only accept the order after payment succeeds", enforced by the database.
  CONSTRAINT paid_before_accept CHECK (status IN ('PLACED', 'CANCELLED') OR payment_status IN ('PAID', 'REFUNDED'))
);
CREATE INDEX orders_waiting_dispatch ON orders (ready_at) WHERE status = 'READY' AND rider_id IS NULL;
CREATE INDEX orders_customer ON orders (customer_id, placed_at DESC);
CREATE INDEX orders_restaurant ON orders (restaurant_id, placed_at DESC);
CREATE INDEX orders_rider_active ON orders (rider_id) WHERE status IN ('READY', 'PICKED_UP');
CREATE INDEX orders_open ON orders (status, zone) WHERE status NOT IN ('DELIVERED', 'CANCELLED');

-- An order is never handed from one rider to another: once rider_id is set it cannot change.
CREATE FUNCTION orders_rider_immutable() RETURNS trigger AS $$
BEGIN
  IF OLD.rider_id IS NOT NULL AND NEW.rider_id IS DISTINCT FROM OLD.rider_id THEN
    RAISE EXCEPTION 'order % already assigned to rider %', OLD.id, OLD.rider_id
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER orders_rider_immutable BEFORE UPDATE ON orders
  FOR EACH ROW EXECUTE FUNCTION orders_rider_immutable();

-- Append-only timeline: status changes, offers, payments. Feeds the support agent and delay classifier.
CREATE TABLE order_events (
  id          bigserial PRIMARY KEY,
  order_id    uuid NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  type        text NOT NULL,
  from_status text,
  to_status   text,
  actor_role  text,
  actor_id    uuid,
  data        jsonb NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX order_events_order ON order_events (order_id, id);

CREATE TABLE offers (
  id           uuid PRIMARY KEY,
  order_id     uuid NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  rider_id     uuid NOT NULL REFERENCES riders (id),
  status       text NOT NULL DEFAULT 'PENDING'
               CHECK (status IN ('PENDING', 'ACCEPTED', 'EXPIRED', 'DECLINED', 'CANCELLED')),
  attempt      integer NOT NULL,
  distance_m   integer NOT NULL,
  pickup_eta_s integer NOT NULL,
  batched_with uuid[] NOT NULL DEFAULT '{}',
  surge_level  text NOT NULL DEFAULT 'NORMAL',
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  responded_at timestamptz
);
-- At most one live offer per order, and at most one accepted offer per order, ever.
CREATE UNIQUE INDEX offers_one_pending_per_order ON offers (order_id) WHERE status = 'PENDING';
CREATE UNIQUE INDEX offers_one_accepted_per_order ON offers (order_id) WHERE status = 'ACCEPTED';
CREATE INDEX offers_rider_pending ON offers (rider_id, expires_at) WHERE status = 'PENDING';
CREATE INDEX offers_order ON offers (order_id, created_at);
CREATE INDEX offers_pending_expiry ON offers (expires_at) WHERE status = 'PENDING';

CREATE TABLE payments (
  id                uuid PRIMARY KEY,
  order_id          uuid NOT NULL REFERENCES orders (id),
  provider_event_id text NOT NULL UNIQUE,
  amount_cents      integer NOT NULL,
  status            text NOT NULL CHECK (status IN ('SUCCEEDED', 'FAILED', 'AMOUNT_MISMATCH', 'DUPLICATE', 'REFUND_REQUIRED')),
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX payments_one_success_per_order ON payments (order_id) WHERE status = 'SUCCEEDED';

-- One row per provider event id: retries of the same event are acknowledged without side effects.
CREATE TABLE webhook_events (
  event_id    text PRIMARY KEY,
  type        text NOT NULL,
  order_id    uuid,
  payload     jsonb NOT NULL,
  outcome     text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);

-- One row per exact signature: a byte-identical re-send of a delivery we already saw is a replay.
CREATE TABLE webhook_deliveries (
  signature_hash text PRIMARY KEY,
  event_id       text NOT NULL,
  signed_at      timestamptz NOT NULL,
  received_at    timestamptz NOT NULL DEFAULT now()
);
