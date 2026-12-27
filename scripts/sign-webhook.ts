/**
 * Prints a ready-to-run curl command that delivers a correctly signed payment webhook.
 *
 *   npm run -s sign-webhook -- <order_id> <amount> [payment.succeeded|payment.failed] [base_url] | sh
 */
import { createHmac, randomUUID } from 'node:crypto';

const [orderId, amount, type = 'payment.succeeded', base = process.env.BASE_URL ?? 'http://localhost:3000'] = process.argv.slice(2);
if (!orderId || !amount) {
  console.error('usage: sign-webhook <order_id> <amount> [type] [base_url]');
  process.exit(1);
}
const secret = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const body = JSON.stringify({ id: `evt_${randomUUID().replace(/-/g, '')}`, type, data: { order_id: orderId, amount: Number(amount) } });
const t = Math.floor(Date.now() / 1000);
const v1 = createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
console.log(`curl -s -X POST ${q(`${base}/api/payments/webhook`)} -H 'content-type: application/json' -H ${q(`x-signature: t=${t},v1=${v1}`)} --data-raw ${q(body)}; echo`);
