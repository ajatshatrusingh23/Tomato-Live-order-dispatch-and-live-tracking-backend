import { type Db, isUuid, many } from '../../infra/db.js';
import type { RequestedItem } from './input.js';
import type { PricedItem } from './types.js';

const DEFAULT_ITEM_CENTS = 15_000;

interface MenuRow {
  id: string;
  name: string;
  price_cents: number;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * Server-side pricing. Items that match the restaurant's menu (by id or name) are always priced
 * from the menu; a client cannot discount them. Off-menu "open" items carry the client's price,
 * and unknown items without a price fall back to a default so load tests that only know a
 * restaurant id still produce valid, payable orders (flagged with price_source).
 */
export async function priceItems(db: Db, restaurantId: string, requested: RequestedItem[], totalHintCents?: number): Promise<PricedItem[]> {
  const menu = await many<MenuRow>(db, 'SELECT id, name, price_cents FROM menu_items WHERE restaurant_id = $1 AND available ORDER BY name', [
    restaurantId,
  ]);
  if (requested.length === 0) {
    if (totalHintCents) {
      return [{ menu_item_id: null, name: 'Order', quantity: 1, unit_price_cents: totalHintCents, line_total_cents: totalHintCents, price_source: 'client' }];
    }
    const sig = menu[0];
    const cents = sig?.price_cents ?? DEFAULT_ITEM_CENTS;
    return [{ menu_item_id: sig?.id ?? null, name: sig?.name ?? 'Chef special', quantity: 1, unit_price_cents: cents, line_total_cents: cents, price_source: sig ? 'menu' : 'default' }];
  }

  const byId = new Map(menu.map((m) => [m.id, m]));
  const byName = new Map(menu.map((m) => [norm(m.name), m]));
  const find = (it: RequestedItem): MenuRow | undefined => {
    if (it.ref && isUuid(it.ref) && byId.has(it.ref)) return byId.get(it.ref);
    for (const key of [it.ref, it.name]) {
      if (!key) continue;
      const k = norm(key);
      const exact = byName.get(k);
      if (exact) return exact;
      if (k.length >= 4) {
        const partial = menu.find((m) => norm(m.name).includes(k));
        if (partial) return partial;
      }
    }
    return undefined;
  };

  return requested.map((it) => {
    const m = find(it);
    const unit = m ? m.price_cents : (it.priceCents ?? DEFAULT_ITEM_CENTS);
    return {
      menu_item_id: m?.id ?? null,
      name: m?.name ?? it.name ?? it.ref ?? 'Item',
      quantity: it.quantity,
      unit_price_cents: unit,
      line_total_cents: unit * it.quantity,
      price_source: m ? 'menu' : it.priceCents ? 'client' : 'default',
    };
  });
}

/** INR 25 base covers 2 km, then INR 8/km, scaled by the zone's surge multiplier, rounded to the rupee. */
export function deliveryFeeCents(distanceM: number, surgeMultiplier: number): number {
  const km = distanceM / 1000;
  const fee = (2500 + Math.max(0, km - 2) * 800) * surgeMultiplier;
  return Math.round(fee / 100) * 100;
}
