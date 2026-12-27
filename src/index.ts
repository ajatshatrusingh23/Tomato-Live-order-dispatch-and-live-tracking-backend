import { buildApp } from './app.js';
import { config } from './config.js';
import { hub } from './infra/bus.js';
import { pool } from './infra/db.js';
import { migrate } from './infra/migrate.js';
import { closeQueue } from './infra/queue.js';
import { redis } from './infra/redis.js';
import { seedAdmin } from './modules/auth/routes.js';
import { startWorker } from './modules/dispatch/worker.js';

/*
 * One deployable, three roles. ROLE=all (default) runs the HTTP API, the dispatch worker and the
 * sweepers in one process; ROLE=api and ROLE=worker split them so each tier scales independently.
 */
const app = await buildApp();
await migrate((m) => app.log.info(m));
await seedAdmin();

const worker = config.role === 'api' ? null : startWorker(app.log);
await app.listen({ port: config.port, host: config.host });
app.log.info({ role: config.role, eval: config.evalEnabled, llm: config.support.llmEnabled, instance: config.instanceId }, 'tomato dispatch up');

let closing = false;
async function shutdown(signal: string) {
  if (closing) return;
  closing = true;
  app.log.info({ signal }, 'shutting down');
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  await app.close().catch(() => undefined);
  await worker?.close().catch(() => undefined);
  await closeQueue().catch(() => undefined);
  await hub.close();
  await redis.quit().catch(() => undefined);
  await pool.end().catch(() => undefined);
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
