import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { FastifyReply, FastifyRequest } from 'fastify';
import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { AppError, forbidden, unauthenticated } from './errors.js';

export const ROLES = ['customer', 'restaurant', 'rider', 'admin'] as const;
export type Role = (typeof ROLES)[number];

export interface Principal {
  id: string;
  role: Role;
}

declare module 'fastify' {
  interface FastifyRequest {
    principal?: Principal;
    authError?: AppError;
  }
}

export function signToken(p: Principal, expiresIn: string = config.jwtTtl): string {
  return jwt.sign({ role: p.role }, config.jwtSecret, {
    subject: p.id,
    expiresIn: expiresIn as jwt.SignOptions['expiresIn'],
    algorithm: 'HS256',
    issuer: 'tomato',
  });
}

export function verifyToken(token: string): Principal {
  try {
    const payload = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'], issuer: 'tomato' }) as jwt.JwtPayload;
    if (!payload.sub || !ROLES.includes(payload.role)) throw new Error('bad claims');
    return { id: payload.sub, role: payload.role as Role };
  } catch (err) {
    const expired = err instanceof jwt.TokenExpiredError;
    throw new AppError(401, expired ? 'TOKEN_EXPIRED' : 'UNAUTHENTICATED', expired ? 'Token expired' : 'Invalid token');
  }
}

/**
 * onRequest hook: resolves the caller once, so rate limiting can key on the user and
 * route guards don't re-verify. EventSource cannot send headers, so `?access_token=`
 * (or `?token=`) is accepted as well; route guards decide whether that is allowed.
 */
export async function attachPrincipal(req: FastifyRequest): Promise<void> {
  const header = req.headers.authorization;
  let token: string | undefined;
  if (header?.toLowerCase().startsWith('bearer ')) token = header.slice(7).trim();
  if (!token) {
    const q = req.query as Record<string, unknown> | undefined;
    const qt = q?.access_token ?? q?.token;
    if (typeof qt === 'string' && qt) token = qt;
  }
  if (!token) return;
  try {
    req.principal = verifyToken(token);
  } catch (err) {
    req.authError = err as AppError;
  }
}

/** Route guard: requires a valid token and (optionally) one of the given roles. */
export function requireRole(...roles: Role[]) {
  return async (req: FastifyRequest, _reply: FastifyReply) => {
    if (!req.principal) throw req.authError ?? unauthenticated();
    if (roles.length && !roles.includes(req.principal.role)) {
      throw forbidden(`This endpoint requires role ${roles.join(' or ')}`, 'ROLE_NOT_ALLOWED', {
        role: req.principal.role,
        allowed_roles: roles,
      });
    }
  };
}

export function principalOf(req: FastifyRequest): Principal {
  if (!req.principal) throw unauthenticated();
  return req.principal;
}

/** Riders may only act on their own /api/riders/:id resources (admins may act on any). */
export function assertSelfOrAdmin(p: Principal, id: string): void {
  if (p.role === 'admin') return;
  if (p.id !== id) throw forbidden('You can only act on your own rider account', 'NOT_YOUR_ACCOUNT');
}

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scrypt(password, salt, 32);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string | null): Promise<boolean> {
  if (!stored) return false;
  const [scheme, saltB64, hashB64] = stored.split('$');
  if (scheme !== 'scrypt' || !saltB64 || !hashB64) return false;
  const expected = Buffer.from(hashB64, 'base64');
  const actual = await scrypt(password, Buffer.from(saltB64, 'base64'), expected.length);
  return timingSafeEqual(actual, expected);
}
