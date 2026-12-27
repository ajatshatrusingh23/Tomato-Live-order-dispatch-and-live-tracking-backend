import { createHmac, timingSafeEqual } from 'node:crypto';

/** X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")> */
export function signPayload(secret: string, rawBody: string | Buffer, t = Math.floor(Date.now() / 1000)): string {
  return `t=${t},v1=${hmac(secret, t, rawBody)}`;
}

function hmac(secret: string, t: number | string, rawBody: string | Buffer): string {
  return createHmac('sha256', secret).update(`${t}.`).update(rawBody).digest('hex');
}

export function parseSignatureHeader(header: string | undefined): { t: number; v1: string[] } | null {
  if (!header || header.length > 2048) return null;
  let t: number | null = null;
  const v1: string[] = [];
  for (const part of header.split(',')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === 't' && /^\d{1,12}$/.test(v)) t = Number(v);
    else if (k === 'v1' && /^[0-9a-f]{64}$/i.test(v)) v1.push(v.toLowerCase());
  }
  return t === null || v1.length === 0 ? null : { t, v1 };
}

export type Verification =
  | { ok: true; t: number; v1: string }
  | { ok: false; status: number; code: string; message: string };

/**
 * Checks, in order: header shape, timestamp freshness (replay window), then a constant-time
 * HMAC comparison over the exact raw bytes received. The body is not parsed until this passes.
 */
export function verifySignature(rawBody: Buffer, header: string | undefined, secret: string, toleranceSec: number, nowSec = Math.floor(Date.now() / 1000)): Verification {
  const parsed = parseSignatureHeader(header);
  if (!parsed) return { ok: false, status: 400, code: 'SIGNATURE_MALFORMED', message: 'X-Signature header missing or malformed (expected t=<unix>,v1=<hex>)' };
  if (Math.abs(nowSec - parsed.t) > toleranceSec) {
    return { ok: false, status: 401, code: 'SIGNATURE_EXPIRED', message: `Signature timestamp is outside the ${toleranceSec}s tolerance window` };
  }
  const expected = Buffer.from(hmac(secret, parsed.t, rawBody), 'hex');
  for (const candidate of parsed.v1) {
    const got = Buffer.from(candidate, 'hex');
    if (got.length === expected.length && timingSafeEqual(got, expected)) return { ok: true, t: parsed.t, v1: candidate };
  }
  return { ok: false, status: 401, code: 'SIGNATURE_INVALID', message: 'Signature does not match payload' };
}
