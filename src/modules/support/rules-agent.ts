import type { Principal } from '../../lib/auth.js';
import type { DelayDiagnosis } from './delay.js';
import { type ToolCallTrace, tracedTool } from './tools.js';

export type Intent = 'why_late' | 'where_is_order' | 'cancel' | 'payment' | 'other';

export interface SupportAnswer {
  answer: string;
  intent: Intent;
  order_id: string | null;
  status: string | null;
  eta_minutes: number | null;
  is_late: boolean | null;
  delay_reason: { code: string; label: string; evidence: string } | null;
  engine: 'claude' | 'rules';
  model?: string;
  grounding: { verified: boolean; checks: string[]; replaced_llm_answer?: boolean; reason?: string };
  tool_calls: ToolCallTrace[];
}

export function detectIntent(question: string): Intent {
  const s = question.toLowerCase();
  if (/\b(late|delay|delayed|so long|too long|taking (so|too) long|slow|overdue|still (not|hasn'?t|isn'?t)|why .*(not|n't)|stuck)\b/.test(s)) return 'why_late';
  if (/\bcancel/.test(s)) return 'cancel';
  if (/\b(refund|charged|payment|paid|pay)\b/.test(s)) return 'payment';
  if (/\b(where|status|track|when|eta|how long|arriv|reach|coming|update|rider|minutes)\b/.test(s)) return 'where_is_order';
  return 'other';
}

const UUID_IN_TEXT = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

type StatusFacts = { order_id: string; status: string; meaning: string; payment_status: string; delivered_at: string | null; cancel_reason: string | null; promised_delivery_at: string | null };
type TrackingFacts = {
  rider: { online: boolean; distance_to_next_stop_m: number | null; heading_to: string; last_location_update_seconds_ago: number | null } | null;
  eta: { minutes: number; arrives_at: string; late_by_minutes: number; batched_with_other_orders: number } | null;
};

const km = (m: number) => (m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m / 10) * 10} m`);

/** Finds the order the customer means: explicit id, an id inside the question, or their latest open order. */
export async function resolveOrderId(p: Principal, question: string, explicit: string | undefined, trace: ToolCallTrace[]): Promise<string | null> {
  if (explicit) return explicit;
  const inText = question.match(UUID_IN_TEXT)?.[0];
  if (inText) return inText;
  const r = await tracedTool(p, trace, 'list_my_orders', {});
  const orders = (r.output as { orders?: Array<{ order_id: string; status: string }> }).orders ?? [];
  return (orders.find((o) => o.status !== 'DELIVERED' && o.status !== 'CANCELLED') ?? orders[0])?.order_id ?? null;
}

function describeNow(s: StatusFacts, t: TrackingFacts | null): string {
  const eta = t?.eta;
  const etaText = eta ? ` Estimated delivery in about ${eta.minutes} min.` : '';
  switch (s.status) {
    case 'DELIVERED':
      return `Your order was delivered${s.delivered_at ? ` at ${s.delivered_at}` : ''} (status: DELIVERED).`;
    case 'CANCELLED':
      return `Your order was cancelled${s.cancel_reason ? ` (${s.cancel_reason.replace(/_/g, ' ')})` : ''} (status: CANCELLED).${s.payment_status === 'REFUNDED' ? ' Your payment has been marked for a full refund.' : ''}`;
    case 'PICKED_UP': {
      const d = t?.rider?.distance_to_next_stop_m;
      return `Your rider has picked up your order and is on the way${d != null ? `, about ${km(d)} from you` : ''} (status: PICKED_UP).${etaText}`;
    }
    case 'READY': {
      if (!t?.rider) return `Your food is ready and we are assigning a delivery rider (status: READY).${etaText}`;
      const d = t.rider.distance_to_next_stop_m;
      return `Your food is ready and your rider is heading to the restaurant to collect it${d != null ? ` (${km(d)} away)` : ''} (status: READY).${etaText}`;
    }
    default:
      return `${s.meaning} (status: ${s.status}).${etaText}`;
  }
}

function explainDelay(s: StatusFacts, d: DelayDiagnosis, t: TrackingFacts | null): string {
  if (s.status === 'CANCELLED') return describeNow(s, t);
  const now = describeNow(s, t);
  if (!d.is_late) {
    const note = d.primary && d.primary.minutes >= 3 ? ` It did lose about ${Math.round(d.primary.minutes)} min because: ${d.primary.label.toLowerCase()}, but it is still within the promised time.` : '';
    return `Your order is not running late: it is on track for the delivery time promised at checkout (${d.promised_at}).${note} ${now}`;
  }
  const main = d.primary!;
  const others = d.reasons.filter((r) => r.code !== main.code && r.minutes > 0).slice(0, 1);
  const also = others.length ? ` It was also slowed by: ${others[0].label.toLowerCase()}.` : '';
  const verb = s.status === 'DELIVERED' ? 'arrived' : 'is running';
  return `Sorry about the wait. Your order ${verb} about ${Math.round(d.late_by_minutes)} min later than promised. Main reason: ${main.label.toLowerCase()} (${main.evidence}).${also} ${now}`;
}

/**
 * Deterministic support engine: the same tools as the LLM agent, with answers assembled only from
 * tool outputs. Used when no API key is configured, when the model refuses or errors, and as the
 * replacement whenever the grounding guard rejects an LLM answer.
 */
export async function answerWithRules(p: Principal, question: string, explicitOrderId?: string, trace: ToolCallTrace[] = []): Promise<SupportAnswer> {
  const intent = detectIntent(question);
  const base = { intent, engine: 'rules' as const, tool_calls: trace };
  const orderId = await resolveOrderId(p, question, explicitOrderId, trace);
  if (!orderId) {
    return {
      ...base,
      answer: "I couldn't find any orders on your account, so there is nothing to track yet.",
      order_id: null,
      status: null,
      eta_minutes: null,
      is_late: null,
      delay_reason: null,
      grounding: { verified: true, checks: ['list_my_orders returned no orders'] },
    };
  }

  const st = await tracedTool(p, trace, 'get_order_status', { order_id: orderId });
  if (!st.ok) {
    return {
      ...base,
      answer: `I couldn't look up that order: ${(st.output as { error: string }).error}. Please check the order id.`,
      order_id: orderId,
      status: null,
      eta_minutes: null,
      is_late: null,
      delay_reason: null,
      grounding: { verified: true, checks: ['get_order_status failed; no status stated'] },
    };
  }
  const s = st.output as StatusFacts;
  const active = s.status !== 'DELIVERED' && s.status !== 'CANCELLED';
  const tr = active ? ((await tracedTool(p, trace, 'get_live_tracking', { order_id: orderId })).output as TrackingFacts) : null;
  const needsDiagnosis = intent === 'why_late' || (active && (tr?.eta?.late_by_minutes ?? 0) > 0);
  const d = needsDiagnosis ? ((await tracedTool(p, trace, 'diagnose_delay', { order_id: orderId })).output as DelayDiagnosis) : null;

  let answer: string;
  switch (intent) {
    case 'why_late':
      answer = explainDelay(s, d!, tr);
      break;
    case 'cancel':
      answer =
        s.status === 'PLACED' || s.status === 'ACCEPTED'
          ? `You can still cancel this order because the food is not ready yet (status: ${s.status}).${s.payment_status === 'PAID' ? ' A paid order is refunded in full when cancelled.' : ''}`
          : `This order can no longer be cancelled by you (status: ${s.status}). ${active ? 'Cancellation is only possible before the food is ready.' : ''}`.trim();
      break;
    case 'payment':
      answer = `Payment status for this order is ${s.payment_status}. ${describeNow(s, tr)}`;
      break;
    default:
      answer = d?.is_late ? explainDelay(s, d, tr) : describeNow(s, tr);
  }

  return {
    ...base,
    answer: answer.replace(/\s+/g, ' ').trim(),
    order_id: orderId,
    status: s.status,
    eta_minutes: tr?.eta?.minutes ?? null,
    is_late: d ? d.is_late : active ? (tr?.eta?.late_by_minutes ?? 0) > 0 : null,
    delay_reason: d?.primary ? { code: d.primary.code, label: d.primary.label, evidence: d.primary.evidence } : null,
    grounding: { verified: true, checks: [`status taken from get_order_status: ${s.status}`] },
  };
}
