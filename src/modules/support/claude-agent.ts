import Anthropic from '@anthropic-ai/sdk';
import { config } from '../../config.js';
import type { Principal } from '../../lib/auth.js';
import { ORDER_STATUSES } from '../orders/state-machine.js';
import { type SupportAnswer, answerWithRules, detectIntent, resolveOrderId } from './rules-agent.js';
import { TOOL_DEFS, type ToolCallTrace, tracedTool } from './tools.js';

type SupportClient = Pick<Anthropic, 'beta'>;
let client: SupportClient | null = null;

/** Tests inject a fake Messages API here. */
export function setSupportClient(c: SupportClient | null) {
  client = c;
}
function getClient(): SupportClient {
  if (!client) client = new Anthropic({ maxRetries: 2, timeout: 30_000 });
  return client;
}

const SYSTEM = `You are Tomato's customer support assistant for food delivery orders.

Facts come only from tools. Before stating anything about an order (status, rider, location, ETA, delay cause), call the tool that returns it in this conversation. If a tool returns an error, or the data isn't available, say so plainly. Never guess a status, an ETA or a reason.

For "where is my order" questions, call get_order_status and get_live_tracking. For "why is it late" questions, also call diagnose_delay and explain its primary reason using its evidence; if it says the order is not late, say it is on track for the promised time. Statuses: PLACED (waiting for payment or restaurant), ACCEPTED (being prepared), READY (food ready; rider assigned or being assigned), PICKED_UP (rider on the way), DELIVERED, CANCELLED.

Reply in 2-4 friendly sentences in the customer's language. Include the status code in parentheses, e.g. "(status: PICKED_UP)". Don't promise refunds or compensation; you can say a paid order that was cancelled is refunded if the data shows payment_status REFUNDED.

Your final message must be JSON matching the schema: answer (the reply text), status_code (the order's status exactly as the latest tool output gave it, or NONE if no order was found), eta_minutes (the ETA minutes from get_live_tracking, or -1 if none).`;

const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    answer: { type: 'string' },
    status_code: { type: 'string', enum: [...ORDER_STATUSES, 'NONE'] },
    eta_minutes: { type: 'integer' },
  },
  required: ['answer', 'status_code', 'eta_minutes'],
  additionalProperties: false,
};

interface Final {
  answer: string;
  status_code: string;
  eta_minutes: number;
}

/** The latest status any tool reported in this conversation; that is the ground truth the answer must match. */
function observedStatus(trace: ToolCallTrace[]): string | null {
  for (let i = trace.length - 1; i >= 0; i--) {
    const out = trace[i].output as { status?: unknown };
    if (trace[i].ok && typeof out?.status === 'string') return out.status;
  }
  return null;
}
function observedEta(trace: ToolCallTrace[]): number | null {
  for (let i = trace.length - 1; i >= 0; i--) {
    const out = trace[i].output as { eta?: { minutes?: number } | null };
    if (trace[i].ok && trace[i].name === 'get_live_tracking') return out?.eta?.minutes ?? null;
  }
  return null;
}

/**
 * Grounding guard. The answer is rejected (and replaced by the deterministic engine) if it cites a
 * status no tool returned, mentions a different status code in its text, or quotes an ETA far from
 * the one the tracking tool computed.
 */
export function checkGrounding(final: Final, trace: ToolCallTrace[]): { ok: boolean; checks: string[]; reason?: string } {
  const status = observedStatus(trace);
  const checks: string[] = [];
  if (!status) {
    if (final.status_code !== 'NONE') return { ok: false, checks, reason: `cited status ${final.status_code} but no tool returned a status` };
    checks.push('no order status was available and none was stated');
  } else {
    if (final.status_code !== status) return { ok: false, checks, reason: `cited status ${final.status_code}, tools returned ${status}` };
    const others = ORDER_STATUSES.filter((s) => s !== status && new RegExp(`\\b${s}\\b`).test(final.answer));
    if (others.length) return { ok: false, checks, reason: `answer text mentions ${others.join(', ')} but the order is ${status}` };
    checks.push(`status ${status} matches tool output`);
  }
  const eta = observedEta(trace);
  if (final.eta_minutes >= 0) {
    if (eta == null) return { ok: false, checks, reason: 'stated an ETA but no tracking ETA was returned' };
    if (Math.abs(final.eta_minutes - eta) > Math.max(3, eta * 0.3)) return { ok: false, checks, reason: `stated ETA ${final.eta_minutes} min, tracking says ${eta}` };
    checks.push(`ETA ${final.eta_minutes} min consistent with tracking (${eta})`);
  }
  return { ok: true, checks };
}

export async function answerWithClaude(p: Principal, question: string, explicitOrderId?: string): Promise<SupportAnswer> {
  const trace: ToolCallTrace[] = [];
  const intent = detectIntent(question);
  // Resolve the order up front so the model starts from the right id (and a customer can't steer it to another's).
  const orderId = await resolveOrderId(p, question, explicitOrderId, trace);
  const messages: Anthropic.Beta.BetaMessageParam[] = [
    {
      role: 'user',
      content: `Customer question: ${question}\n\n${orderId ? `The order in question is ${orderId}.` : 'No order could be found on this account.'}`,
    },
  ];

  const fallback = async (reason: string) => {
    const r = await answerWithRules(p, question, orderId ?? undefined, []);
    return { ...r, grounding: { ...r.grounding, replaced_llm_answer: true, reason } };
  };

  try {
    const c = getClient();
    for (let round = 0; round < config.support.maxToolRounds; round++) {
      const resp = await c.beta.messages.create({
        model: config.support.model,
        max_tokens: 4096,
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        system: SYSTEM,
        tools: TOOL_DEFS,
        messages,
        output_config: { effort: 'low', format: { type: 'json_schema', schema: OUTPUT_SCHEMA } },
      });
      if (resp.stop_reason === 'refusal') return fallback('model declined the request');
      if (resp.stop_reason === 'tool_use' || resp.stop_reason === 'pause_turn') {
        messages.push({ role: 'assistant', content: resp.content });
        if (resp.stop_reason === 'pause_turn') continue;
        const uses = resp.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use');
        const results: Anthropic.Beta.BetaToolResultBlockParam[] = await Promise.all(
          uses.map(async (u) => {
            const r = await tracedTool(p, trace, u.name, (u.input ?? {}) as Record<string, unknown>);
            return { type: 'tool_result' as const, tool_use_id: u.id, content: JSON.stringify(r.output), is_error: !r.ok };
          }),
        );
        messages.push({ role: 'user', content: results });
        continue;
      }
      const text = resp.content
        .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text')
        .map((b) => b.text)
        .join('')
        .trim();
      let final: Final;
      try {
        final = JSON.parse(text) as Final;
        if (typeof final.answer !== 'string' || typeof final.status_code !== 'string') throw new Error('shape');
      } catch {
        return fallback('model output was not valid JSON');
      }
      const g = checkGrounding(final, trace);
      if (!g.ok) return fallback(`grounding check failed: ${g.reason}`);
      const status = observedStatus(trace);
      const diag = [...trace].reverse().find((t) => t.name === 'diagnose_delay' && t.ok)?.output as
        | { is_late: boolean; primary: { code: string; label: string; evidence: string } | null }
        | undefined;
      return {
        answer: final.answer,
        intent,
        order_id: orderId,
        status,
        eta_minutes: final.eta_minutes >= 0 ? final.eta_minutes : observedEta(trace),
        is_late: diag ? diag.is_late : null,
        delay_reason: diag?.primary ? { code: diag.primary.code, label: diag.primary.label, evidence: diag.primary.evidence } : null,
        engine: 'claude',
        model: resp.model,
        grounding: { verified: true, checks: g.checks },
        tool_calls: trace,
      };
    }
    return fallback('tool loop did not finish');
  } catch (err) {
    if (err instanceof Anthropic.APIError) return fallback(`model API error ${err.status ?? 'network'}`);
    throw err;
  }
}

export async function answerSupport(p: Principal, question: string, orderId?: string): Promise<SupportAnswer> {
  if (config.support.llmEnabled || client) return answerWithClaude(p, question, orderId);
  return answerWithRules(p, question, orderId);
}
