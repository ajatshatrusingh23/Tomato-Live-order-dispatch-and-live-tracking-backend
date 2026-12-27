import { randomUUID } from 'node:crypto';
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { Type } from 'typebox';
import { config } from '../../config.js';
import { one, pool, tx } from '../../infra/db.js';
import { hashPassword, principalOf, requireRole, signToken, verifyPassword } from '../../lib/auth.js';
import { AppError, badRequest, conflict } from '../../lib/errors.js';
import { bearer, errorResponses } from '../../lib/schemas.js';
import { seedDefaultMenu } from '../eval/actors.js';

const Register = Type.Object({
  role: Type.Union([Type.Literal('customer'), Type.Literal('restaurant'), Type.Literal('rider')]),
  name: Type.String({ minLength: 1, maxLength: 120 }),
  email: Type.String({ format: 'email', maxLength: 200 }),
  password: Type.String({ minLength: 8, maxLength: 200 }),
  lat: Type.Optional(Type.Number({ minimum: -90, maximum: 90, description: 'Required for restaurants; customers: saved delivery location' })),
  lng: Type.Optional(Type.Number({ minimum: -180, maximum: 180 })),
  address: Type.Optional(Type.String({ maxLength: 300 })),
  capacity: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, description: 'Riders only; default 2' })),
  prep_minutes: Type.Optional(Type.Integer({ minimum: 1, maximum: 120, description: 'Restaurants only; default 12' })),
});

export const authRoutes: FastifyPluginAsyncTypebox = async (app) => {
  app.post(
    '/api/auth/register',
    { schema: { tags: ['auth'], summary: 'Register a customer, restaurant or rider', body: Register, response: errorResponses(400, 409) }, config: { rateLimit: { bucket: 'auth', max: 30, windowSec: 60 } } },
    async (req, reply) => {
      const b = req.body;
      if (b.role === 'restaurant' && (b.lat === undefined || b.lng === undefined)) throw badRequest('Restaurants need a location', [{ field: 'lat/lng', message: 'is required for restaurants' }]);
      const id = randomUUID();
      const hash = await hashPassword(b.password);
      try {
        await tx(async (c) => {
          await c.query('INSERT INTO users (id, role, name, email, password_hash) VALUES ($1, $2, $3, $4, $5)', [id, b.role, b.name, b.email.toLowerCase(), hash]);
          if (b.role === 'customer') await c.query('INSERT INTO customers (id, name, lat, lng, address) VALUES ($1, $2, $3, $4, $5)', [id, b.name, b.lat ?? null, b.lng ?? null, b.address ?? null]);
          if (b.role === 'rider') await c.query('INSERT INTO riders (id, name, capacity) VALUES ($1, $2, $3)', [id, b.name, b.capacity ?? 2]);
          if (b.role === 'restaurant') await c.query('INSERT INTO restaurants (id, name, lat, lng, prep_minutes) VALUES ($1, $2, $3, $4, $5)', [id, b.name, b.lat, b.lng, b.prep_minutes ?? 12]);
        });
      } catch (err) {
        if ((err as { code?: string }).code === '23505') throw conflict('EMAIL_TAKEN', 'An account with this email already exists');
        throw err;
      }
      if (b.role === 'restaurant') await seedDefaultMenu(id);
      return reply.status(201).send({ user: { id, role: b.role, name: b.name, email: b.email.toLowerCase() }, token: signToken({ id, role: b.role }) });
    },
  );

  app.post(
    '/api/auth/login',
    {
      schema: { tags: ['auth'], summary: 'Exchange email + password for a JWT', body: Type.Object({ email: Type.String(), password: Type.String() }), response: errorResponses(400, 401) },
      config: { rateLimit: { bucket: 'login', max: 20, windowSec: 60 } },
    },
    async (req) => {
      const u = await one<{ id: string; role: 'customer' | 'restaurant' | 'rider' | 'admin'; name: string; password_hash: string | null }>(
        pool,
        'SELECT id, role, name, password_hash FROM users WHERE email = $1',
        [req.body.email.toLowerCase()],
      );
      if (!u || !(await verifyPassword(req.body.password, u.password_hash))) throw new AppError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect');
      return { user: { id: u.id, role: u.role, name: u.name }, token: signToken({ id: u.id, role: u.role }) };
    },
  );

  app.get('/api/auth/me', { onRequest: requireRole(), schema: { tags: ['auth'], summary: 'The caller, decoded from the JWT', security: bearer } }, async (req) => {
    const p = principalOf(req);
    const u = await one(pool, 'SELECT id, role, name, email, created_at FROM users WHERE id = $1', [p.id]);
    return { principal: p, user: u };
  });
};

/** Seeds the ops admin from ADMIN_EMAIL / ADMIN_PASSWORD on boot (idempotent). */
export async function seedAdmin(): Promise<void> {
  const { email, password } = config.admin;
  if (!email || !password) return;
  const exists = await one(pool, 'SELECT 1 FROM users WHERE email = $1', [email.toLowerCase()]);
  if (exists) return;
  await pool.query('INSERT INTO users (id, role, name, email, password_hash) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING', [
    randomUUID(), 'admin', 'Ops admin', email.toLowerCase(), await hashPassword(password),
  ]);
}

