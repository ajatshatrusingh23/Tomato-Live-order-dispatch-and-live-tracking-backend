import { createHash } from 'node:crypto';
import { badRequest } from '../../lib/errors.js';
import { type LatLng, isLat, isLng } from '../../lib/geo.js';

export interface RequestedItem {
  ref?: string;
  name?: string;
  quantity: number;
  priceCents?: number;
}

export interface NormalizedOrderInput {
  restaurantId: string;
  items: RequestedItem[];
  drop?: LatLng & { address?: string };
  notes?: string;
  totalHintCents?: number;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const pick = (o: Obj, ...keys: string[]) => {
  for (const k of keys) if (o[k] !== undefined && o[k] !== null) return o[k];
  return undefined;
};
const num = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? Number(v) : v);

function money(major: unknown, minor: unknown, field: string, issues: Issue[]): number | undefined {
  if (minor !== undefined) {
    const m = num(minor);
    if (typeof m !== 'number' || !Number.isInteger(m) || m <= 0) issues.push({ field, message: 'must be a positive integer (minor units)' });
    else return m;
  } else if (major !== undefined) {
    const m = num(major);
    if (typeof m !== 'number' || !Number.isFinite(m) || m <= 0 || m > 100_000) issues.push({ field, message: 'must be a positive amount' });
    else return Math.round(m * 100);
  }
  return undefined;
}

function latLng(o: unknown): (LatLng & { address?: string }) | undefined {
  if (!isObj(o)) return undefined;
  const lat = num(pick(o, 'lat', 'latitude'));
  const lng = num(pick(o, 'lng', 'lon', 'long', 'longitude'));
  if (lat === undefined && lng === undefined) return undefined;
  const address = pick(o, 'address', 'line1', 'text', 'formatted');
  return { lat: lat as number, lng: lng as number, ...(typeof address === 'string' ? { address } : {}) };
}

interface Issue {
  field: string;
  message: string;
}

/**
 * The brief fixes the endpoint, not the body, so creation accepts the common spellings
 * (restaurant_id/restaurantId, qty/quantity, delivery/dropoff/location, ...) and maps them
 * to one internal shape. Everything that is present is still validated strictly.
 */
export function normalizeOrderInput(body: unknown): NormalizedOrderInput {
  if (!isObj(body)) throw badRequest('Request body must be a JSON object');
  const issues: Issue[] = [];

  const r = pick(body, 'restaurant_id', 'restaurantId', 'restaurant');
  const restaurantId = isObj(r) ? (r.id as string) : (r as string);
  if (typeof restaurantId !== 'string' || !restaurantId) issues.push({ field: 'restaurant_id', message: 'is required' });

  const rawItems = pick(body, 'items', 'line_items', 'lineItems', 'cart');
  const items: RequestedItem[] = [];
  if (rawItems !== undefined) {
    if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > 50) {
      issues.push({ field: 'items', message: 'must be a non-empty array of at most 50 items' });
    } else {
      rawItems.forEach((it, i) => {
        if (typeof it === 'string') return void items.push({ name: it, quantity: 1 });
        if (!isObj(it)) return void issues.push({ field: `items[${i}]`, message: 'must be an object' });
        const ref = pick(it, 'menu_item_id', 'menuItemId', 'item_id', 'itemId', 'id', 'sku');
        const name = pick(it, 'name', 'title');
        const q = num(pick(it, 'quantity', 'qty', 'count') ?? 1);
        if (typeof q !== 'number' || !Number.isInteger(q) || q < 1 || q > 50) {
          issues.push({ field: `items[${i}].quantity`, message: 'must be an integer between 1 and 50' });
        }
        const priceCents = money(
          pick(it, 'price', 'unit_price', 'unitPrice', 'amount'),
          pick(it, 'price_cents', 'unit_price_cents', 'priceCents'),
          `items[${i}].price`,
          issues,
        );
        if (ref === undefined && name === undefined && priceCents === undefined) {
          issues.push({ field: `items[${i}]`, message: 'needs a menu_item_id, a name or a price' });
        }
        items.push({
          ref: ref === undefined ? undefined : String(ref),
          name: typeof name === 'string' ? name.slice(0, 120) : undefined,
          quantity: q as number,
          priceCents,
        });
      });
    }
  }

  let drop =
    latLng(pick(body, 'delivery', 'dropoff', 'drop', 'delivery_location', 'deliveryLocation', 'destination', 'address', 'location', 'customer_location')) ??
    (pick(body, 'delivery_lat', 'drop_lat') !== undefined
      ? { lat: num(pick(body, 'delivery_lat', 'drop_lat')) as number, lng: num(pick(body, 'delivery_lng', 'drop_lng')) as number }
      : undefined);
  if (drop && (!isLat(drop.lat) || !isLng(drop.lng))) {
    issues.push({ field: 'delivery', message: 'lat must be within [-90, 90] and lng within [-180, 180]' });
    drop = undefined;
  }
  const addr = pick(body, 'delivery_address', 'address_text');
  if (drop && typeof addr === 'string') drop.address = addr;

  const notes = pick(body, 'notes', 'instructions');
  const totalHintCents = items.length ? undefined : money(pick(body, 'total', 'amount'), pick(body, 'total_cents'), 'total', issues);

  if (issues.length) throw badRequest('Invalid order request', issues);
  return {
    restaurantId,
    items,
    drop,
    notes: typeof notes === 'string' ? notes.slice(0, 500) : undefined,
    totalHintCents,
  };
}

/** Canonical JSON (sorted keys) so the same logical body always hashes the same. */
export function requestHash(body: unknown): string {
  const canon = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(canon) : isObj(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v;
  return createHash('sha256').update(JSON.stringify(canon(body ?? null))).digest('hex');
}
