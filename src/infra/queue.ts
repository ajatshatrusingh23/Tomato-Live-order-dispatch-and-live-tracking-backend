import { Queue } from 'bullmq';
import { config } from '../config.js';
import { createRedis } from './redis.js';

export const QUEUE_NAME = 'dispatch';
export const BULL_PREFIX = `${config.redisPrefix}bull`;

export type JobData =
  | { name: 'dispatch-order'; data: { orderId: string; reason: string } }
  | { name: 'offer-timeout'; data: { offerId: string } }
  | { name: 'rider-available'; data: { riderId: string } }
  | { name: 'mock-payment'; data: { orderId: string; amount: number; outcome: 'succeeded' | 'failed' } };

let queue: Queue | null = null;

export function getQueue(): Queue {
  if (!queue) {
    queue = new Queue(QUEUE_NAME, {
      connection: createRedis('queue', { forBull: true }),
      prefix: BULL_PREFIX,
      defaultJobOptions: { removeOnComplete: true, removeOnFail: 500 },
    });
  }
  return queue;
}

/**
 * Enqueue a dispatch attempt. The job id buckets triggers that land within 250 ms of each other,
 * so a burst of "order ready" / "rider freed" / sweeper events costs one attempt. Correctness never
 * depends on this de-duplication: the dispatcher locks the order row and the DB allows only one
 * live offer per order.
 */
export async function enqueueDispatch(orderId: string, opts: { delayMs?: number; reason?: string; priority?: number } = {}) {
  const delayMs = Math.max(0, Math.round(opts.delayMs ?? 0));
  const due = Date.now() + delayMs;
  await getQueue().add(
    'dispatch-order',
    { orderId, reason: opts.reason ?? 'ready' },
    {
      jobId: `dispatch-${orderId}-${Math.floor(due / 250)}`,
      delay: delayMs,
      priority: opts.priority,
      attempts: 3,
      backoff: { type: 'fixed', delay: 500 },
    },
  );
}

/** Fires once when the offer's 30 s window closes. Accepting after expiry is rejected regardless. */
export async function scheduleOfferTimeout(offerId: string, expiresAt: Date) {
  const delay = Math.max(0, expiresAt.getTime() - Date.now()) + 150;
  await getQueue().add('offer-timeout', { offerId }, { jobId: `offer-timeout-${offerId}`, delay, attempts: 5, backoff: { type: 'fixed', delay: 1000 } });
}

export async function enqueueRiderAvailable(riderId: string) {
  await getQueue().add('rider-available', { riderId }, { jobId: `rider-available-${riderId}-${Math.floor(Date.now() / 1000)}` });
}

export async function enqueueMockPayment(orderId: string, amount: number, outcome: 'succeeded' | 'failed', delayMs = 500) {
  await getQueue().add('mock-payment', { orderId, amount, outcome }, { delay: delayMs, attempts: 5, backoff: { type: 'exponential', delay: 1000 } });
}

export async function closeQueue(): Promise<void> {
  if (queue) await queue.close();
  queue = null;
}
