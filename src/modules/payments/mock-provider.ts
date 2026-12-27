import { randomUUID } from 'node:crypto';
import { config } from '../../config.js';
import { signPayload } from './signature.js';

/**
 * The mock payment provider. It lives outside the request path: checkout enqueues a job, and the
 * worker calls our own public webhook URL with a signed event, exactly like a real PSP would.
 */
export async function sendMockPayment(job: { orderId: string; amount: number; outcome: 'succeeded' | 'failed' }) {
  const event = {
    id: `evt_${randomUUID().replace(/-/g, '')}`,
    type: job.outcome === 'failed' ? 'payment.failed' : 'payment.succeeded',
    created: Math.floor(Date.now() / 1000),
    data: { order_id: job.orderId, amount: job.amount },
  };
  const body = JSON.stringify(event);
  const res = await fetch(`${config.publicBaseUrl}/api/payments/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Signature': signPayload(config.payments.webhookSecret, body) },
    body,
    signal: AbortSignal.timeout(10_000),
  });
  if (res.status >= 500) throw new Error(`webhook endpoint returned ${res.status}`); // retried by the queue
  return { event_id: event.id, status: res.status };
}
