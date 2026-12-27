import { type Job, Worker } from 'bullmq';
import { config } from '../../config.js';
import { BULL_PREFIX, QUEUE_NAME, enqueueRiderAvailable } from '../../infra/queue.js';
import { K, createRedis, redis } from '../../infra/redis.js';
import { sendMockPayment } from '../payments/mock-provider.js';
import { reconcilePresence, sweepOfflineRiders } from '../riders/presence.js';
import { dispatchOrder, onRiderAvailable, reconcileWaitingOrders } from './dispatcher.js';
import { expireOffer, expireStaleOffers } from './offers.js';
import { computeSurge } from './surge.js';

type Log = { info: (o: object, msg?: string) => void; error: (o: object, msg?: string) => void };

async function handle(job: Job): Promise<unknown> {
  switch (job.name) {
    case 'dispatch-order': {
      const reason = String(job.data.reason ?? '');
      const streak = reason.startsWith('retry:') ? Number(reason.slice(6)) || 0 : 0;
      return dispatchOrder(job.data.orderId, streak);
    }
    case 'offer-timeout': {
      const r = await expireOffer(job.data.offerId, 'TIMEOUT');
      if (r === 'early') throw new Error('offer window still open; retrying'); // clock skew between app and DB
      return r;
    }
    case 'rider-available':
      return onRiderAvailable(job.data.riderId);
    case 'mock-payment':
      return sendMockPayment(job.data);
    default:
      throw new Error(`unknown job ${job.name}`);
  }
}

// Leader election for the sweepers: one instance runs them, any instance can take over in 10 s.
const LEADER = `
local v = redis.call('GET', KEYS[1])
if not v then redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2]) return 1 end
if v == ARGV[1] then redis.call('PEXPIRE', KEYS[1], ARGV[2]) return 1 end
return 0
`;

export function startWorker(log: Log) {
  const worker = new Worker(QUEUE_NAME, handle, {
    connection: createRedis('worker', { forBull: true }),
    prefix: BULL_PREFIX,
    concurrency: config.dispatch.workerConcurrency,
  });
  worker.on('failed', (job, err) => log.error({ job: job?.name, id: job?.id, err: err.message }, 'job failed'));

  let running = false;
  let stopped = false;
  const tick = async () => {
    if (running || stopped) return;
    running = true;
    try {
      const leader = Number(await redis.eval(LEADER, 1, K.lock('sweeper'), config.instanceId, 10_000)) === 1;
      if (!leader) return;
      const [offline, expired, rescued] = await Promise.all([sweepOfflineRiders(), expireStaleOffers(), reconcileWaitingOrders()]);
      const revived = await reconcilePresence(); // after the offline sweep, so it sees its writes
      for (const id of revived) await enqueueRiderAvailable(id);
      await computeSurge();
      if (offline.length || expired || rescued || revived.length) log.info({ offline: offline.length, expired, rescued, revived: revived.length }, 'sweep');
    } catch (err) {
      log.error({ err: (err as Error).message }, 'sweep failed');
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, config.dispatch.sweepIntervalMs);
  void tick();

  return {
    worker,
    async close() {
      stopped = true;
      clearInterval(timer);
      await worker.close();
    },
  };
}
