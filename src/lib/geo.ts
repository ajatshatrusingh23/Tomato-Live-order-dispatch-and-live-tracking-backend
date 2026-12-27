export interface LatLng {
  lat: number;
  lng: number;
}

const EARTH_RADIUS_M = 6_371_008.8;
const rad = (d: number) => (d * Math.PI) / 180;

export function haversineM(a: LatLng, b: LatLng): number {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function bearingDeg(a: LatLng, b: LatLng): number {
  const y = Math.sin(rad(b.lng - a.lng)) * Math.cos(rad(b.lat));
  const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lng - a.lng));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

/** Uniformly distributed point inside a disc of radiusM around center. */
export function randomPointNear(center: LatLng, radiusM: number, rand: () => number = Math.random): LatLng {
  const r = radiusM * Math.sqrt(rand());
  const theta = 2 * Math.PI * rand();
  const dLat = (r * Math.cos(theta)) / 111_320;
  const dLng = (r * Math.sin(theta)) / (111_320 * Math.cos(rad(center.lat)));
  return { lat: round6(center.lat + dLat), lng: round6(center.lng + dLng) };
}

/** Moves `from` towards `to` by at most stepM metres. */
export function stepTowards(from: LatLng, to: LatLng, stepM: number): LatLng {
  const d = haversineM(from, to);
  if (d <= stepM || d === 0) return { ...to };
  const f = stepM / d;
  return { lat: round6(from.lat + (to.lat - from.lat) * f), lng: round6(from.lng + (to.lng - from.lng) * f) };
}

/** ~5 km grid cell used for surge accounting. Cheap, stable, and good enough for one city. */
export function zoneOf(p: LatLng): string {
  return `z${Math.floor(p.lat / 0.045)}_${Math.floor(p.lng / 0.045)}`;
}

export const isLat = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= -90 && v <= 90;
export const isLng = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= -180 && v <= 180;
export const round6 = (v: number) => Math.round(v * 1e6) / 1e6;
