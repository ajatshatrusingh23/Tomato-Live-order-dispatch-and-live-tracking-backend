import pg from 'pg';
import { Redis } from 'ioredis';

/** Fresh test database + empty Redis DB for every run. */
export default async function setup() {
  const url = new URL(process.env.TEST_DATABASE_URL ?? 'postgres://tomato:tomato@localhost:5435/tomato_test');
  const dbName = url.pathname.slice(1);
  const admin = new pg.Client({ connectionString: Object.assign(new URL(url), { pathname: '/postgres' }).toString() });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${dbName}`);
  await admin.end();

  const redis = new Redis(process.env.TEST_REDIS_URL ?? 'redis://localhost:6380/1');
  await redis.flushdb();
  await redis.quit();

  process.env.DATABASE_URL = url.toString();
  process.env.REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://localhost:6380/1';
  process.env.NODE_ENV = 'test';
  const { migrate } = await import('../src/infra/migrate.js');
  const { pool } = await import('../src/infra/db.js');
  await migrate();
  await pool.end();
  const { redis: appRedis } = await import('../src/infra/redis.js');
  await appRedis.quit();
}
