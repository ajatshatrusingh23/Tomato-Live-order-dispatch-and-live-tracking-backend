import { randomUUID } from 'node:crypto';
import { pool, tx } from '../../infra/db.js';
import { signToken } from '../../lib/auth.js';
import { type LatLng, randomPointNear } from '../../lib/geo.js';
import { seedRiderPosition } from '../riders/location.js';

const MENU = [
  ['Margherita Pizza', 29900],
  ['Paneer Tikka', 24900],
  ['Veg Burger', 14900],
  ['Chicken Biryani', 32900],
  ['Masala Dosa', 11900],
  ['Butter Chicken', 34900],
  ['Cold Coffee', 9900],
  ['Gulab Jamun', 7900],
] as const;

export interface ActorRequest {
  riders: number;
  restaurants: number;
  customers: number;
  near: LatLng;
  riderCapacity: number;
  admin?: boolean;
}

/**
 * Creates actors in bulk (one INSERT per table via unnest) so the evaluators can spin up hundreds
 * of riders in one call. Riders are placed online at a random point near `near` so they are
 * dispatchable immediately; they go offline after 60 s unless they start pinging.
 */
export async function createActors(r: ActorRequest) {
  const mk = (n: number) => Array.from({ length: n }, () => randomUUID());
  const riderIds = mk(r.riders);
  const restIds = mk(r.restaurants);
  const custIds = mk(r.customers);
  const adminId = r.admin ? randomUUID() : null;
  const riderPos = riderIds.map(() => randomPointNear(r.near, 3000));
  const restPos = restIds.map(() => randomPointNear(r.near, 2500));
  const custPos = custIds.map(() => randomPointNear(r.near, 4000));
  const tag = Date.now().toString(36).slice(-4);

  await tx(async (c) => {
    const users = [
      ...riderIds.map((id, i) => [id, 'rider', `Rider ${tag}-${i + 1}`]),
      ...restIds.map((id, i) => [id, 'restaurant', `Restaurant ${tag}-${i + 1}`]),
      ...custIds.map((id, i) => [id, 'customer', `Customer ${tag}-${i + 1}`]),
      ...(adminId ? [[adminId, 'admin', `Eval admin ${tag}`]] : []),
    ];
    if (users.length) {
      await c.query('INSERT INTO users (id, role, name) SELECT * FROM unnest($1::uuid[], $2::text[], $3::text[])', [
        users.map((u) => u[0]),
        users.map((u) => u[1]),
        users.map((u) => u[2]),
      ]);
    }
    if (riderIds.length) {
      await c.query(
        `INSERT INTO riders (id, name, capacity, online, last_seen_at)
         SELECT id, 'Rider ' || $3 || '-' || ord, $2, true, now() FROM unnest($1::uuid[]) WITH ORDINALITY AS t(id, ord)`,
        [riderIds, r.riderCapacity, tag],
      );
    }
    if (restIds.length) {
      await c.query(
        `INSERT INTO restaurants (id, name, lat, lng, prep_minutes)
         SELECT id, 'Restaurant ' || $5 || '-' || ord, lat, lng, $4
           FROM unnest($1::uuid[], $2::float8[], $3::float8[]) WITH ORDINALITY AS t(id, lat, lng, ord)`,
        [restIds, restPos.map((p) => p.lat), restPos.map((p) => p.lng), 12, tag],
      );
      const menu = restIds.flatMap((rid) => MENU.map(([name, price]) => [randomUUID(), rid, name, price] as const));
      await c.query('INSERT INTO menu_items (id, restaurant_id, name, price_cents) SELECT * FROM unnest($1::uuid[], $2::uuid[], $3::text[], $4::int[])', [
        menu.map((m) => m[0]),
        menu.map((m) => m[1]),
        menu.map((m) => m[2]),
        menu.map((m) => m[3]),
      ]);
    }
    if (custIds.length) {
      await c.query(
        `INSERT INTO customers (id, name, lat, lng, address)
         SELECT id, 'Customer ' || $4 || '-' || ord, lat, lng, 'Flat ' || ord || ', Test Street'
           FROM unnest($1::uuid[], $2::float8[], $3::float8[]) WITH ORDINALITY AS t(id, lat, lng, ord)`,
        [custIds, custPos.map((p) => p.lat), custPos.map((p) => p.lng), tag],
      );
    }
  });
  await Promise.all(riderIds.map((id, i) => seedRiderPosition(id, riderPos[i])));

  return {
    riders: riderIds.map((id, i) => ({ id, token: signToken({ id, role: 'rider' }), capacity: r.riderCapacity, location: riderPos[i] })),
    restaurants: restIds.map((id, i) => ({ id, token: signToken({ id, role: 'restaurant' }), location: restPos[i] })),
    customers: custIds.map((id, i) => ({ id, token: signToken({ id, role: 'customer' }), location: custPos[i] })),
    ...(adminId ? { admin: { id: adminId, token: signToken({ id: adminId, role: 'admin' }) } } : {}),
  };
}

export async function seedDefaultMenu(restaurantId: string): Promise<void> {
  await pool.query('INSERT INTO menu_items (id, restaurant_id, name, price_cents) SELECT * FROM unnest($1::uuid[], $2::uuid[], $3::text[], $4::int[])', [
    MENU.map(() => randomUUID()),
    MENU.map(() => restaurantId),
    MENU.map((m) => m[0]),
    MENU.map((m) => m[1]),
  ]);
}
