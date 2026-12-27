import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { pool } from '../src/infra/db.js';
import { setSupportClient } from '../src/modules/support/claude-agent.js';
import { type Actors, actors, api, freshArea, ping, placeOrder, readyOrder, startServer, waitForOffer } from './helpers.js';

let server: Awaited<ReturnType<typeof startServer>>;
let A: Actors;
beforeAll(async () => {
  server = await startServer();
  A = await actors({ riders: 1, restaurants: 1, customers: 2, near: freshArea() });
});
afterAll(() => server.close());
afterEach(() => setSupportClient(null));

const ask = (token: string, question: string, order_id?: string) => api('POST', '/api/support/ask', { token, body: { question, order_id } });

describe('AI support (deterministic engine, no API key)', () => {
  it('answers "where is my order" with the real status, through tool calls', async () => {
    const o = await placeOrder(A.customers[0], A.restaurants[0].id);
    const r = await ask(A.customers[0].token, 'Where is my order?', o.id);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ engine: 'rules', intent: 'where_is_order', order_id: o.id, status: 'PLACED' });
    expect(r.body.answer).toMatch(/PLACED/);
    expect(r.body.answer).not.toMatch(/rider|picked up|on the way|delivered/i);
    expect(r.body.tool_calls.map((t: { name: string }) => t.name)).toEqual(['get_order_status', 'get_live_tracking']);
  });

  it('finds the latest open order when no id is given', async () => {
    const r = await ask(A.customers[1].token, 'any update on my food?');
    expect(r.body.status).toBeNull();
    expect(r.body.answer).toMatch(/couldn't find any orders/);
    const o = await readyOrder(A.customers[1], A.restaurants[0]);
    const again = await ask(A.customers[1].token, 'where is it');
    expect(again.body).toMatchObject({ order_id: o.id, status: 'READY' });
  });

  it('explains a late order with the classified reason and evidence', async () => {
    const o = await readyOrder(A.customers[0], A.restaurants[0]);
    // Make history: accepted 40 min ago, ready 25 min ago, promised 10 min ago, two lapsed offers.
    await pool.query(
      `UPDATE orders SET placed_at = now() - interval '41 minutes', paid_at = now() - interval '41 minutes', accepted_at = now() - interval '40 minutes',
              ready_at = now() - interval '25 minutes', promised_at = now() - interval '10 minutes' WHERE id = $1`,
      [o.id],
    );
    const r = await ask(A.customers[0].token, 'Why is my order so late?', o.id);
    expect(r.body).toMatchObject({ intent: 'why_late', status: 'READY', is_late: true });
    expect(['NO_RIDER_AVAILABLE', 'OFFERS_NOT_ACCEPTED']).toContain(r.body.delay_reason.code);
    expect(r.body.answer).toMatch(/later than promised/);
    expect(r.body.tool_calls.map((t: { name: string }) => t.name)).toContain('diagnose_delay');
  });

  it("refuses to describe another customer's order", async () => {
    const o = await placeOrder(A.customers[0], A.restaurants[0].id);
    const r = await ask(A.customers[1].token, 'where is my order', o.id);
    expect(r.body.status).toBeNull();
    expect(r.body.answer).toMatch(/couldn't look up/);
  });

  it('lists ops delay classifications for admins', async () => {
    const r = await api('GET', '/api/ops/delays', { token: A.admin.token });
    expect(r.status).toBe(200);
    expect(r.body.late_orders).toBeGreaterThan(0);
    expect(r.body.by_primary_reason[0]).toMatchObject({ code: expect.any(String), count: expect.any(Number) });
  });
});

/** A scripted stand-in for the Messages API: tool_use turns, then a final JSON answer. */
function fakeClaude(script: (round: number, lastToolResults: unknown[]) => { tools?: Array<{ name: string; input: object }>; final?: object }) {
  let round = 0;
  const calls: unknown[] = [];
  return {
    calls,
    client: {
      beta: {
        messages: {
          create: async (req: { messages: Array<{ role: string; content: unknown }> }) => {
            calls.push(req);
            const last = req.messages[req.messages.length - 1];
            const results = Array.isArray(last.content) ? (last.content as Array<{ content: string }>).map((c) => JSON.parse(c.content)) : [];
            const step = script(round++, results);
            if (step.tools) {
              return {
                model: 'fake',
                stop_reason: 'tool_use',
                content: step.tools.map((t, i) => ({ type: 'tool_use', id: `tu_${round}_${i}`, name: t.name, input: t.input })),
              };
            }
            return { model: 'fake-claude', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(step.final) }] };
          },
        },
      },
    } as never,
  };
}

describe('AI support (Claude tool loop with grounding guard)', () => {
  it('returns the model answer when it matches the tool outputs', async () => {
    const near = freshArea();
    const B = await actors({ riders: 1, restaurants: 1, customers: 1, near });
    await ping(B.riders[0], B.restaurants[0].location.lat, B.restaurants[0].location.lng);
    const o = await readyOrder(B.customers[0], B.restaurants[0]);
    const offer = await waitForOffer(B.riders[0], o.id);
    await api('POST', `/api/riders/${B.riders[0].id}/offers/${offer.offer_id}/accept`, { token: B.riders[0].token });

    let eta = 0;
    const fake = fakeClaude((round, results) => {
      if (round === 0) return { tools: [{ name: 'get_order_status', input: { order_id: o.id } }, { name: 'get_live_tracking', input: { order_id: o.id } }] };
      eta = (results[1] as { eta: { minutes: number } }).eta.minutes;
      return { final: { answer: `Your food is ready and your rider is collecting it (status: READY). About ${eta} min to go.`, status_code: 'READY', eta_minutes: eta } };
    });
    setSupportClient(fake.client);
    const r = await ask(B.customers[0].token, 'where is my order?', o.id);
    expect(r.body).toMatchObject({ engine: 'claude', model: 'fake-claude', status: 'READY', eta_minutes: eta, grounding: { verified: true } });
    expect(r.body.tool_calls.map((t: { name: string }) => t.name)).toEqual(['get_order_status', 'get_live_tracking']);
    expect(fake.calls).toHaveLength(2);
  });

  it('throws away an answer that invents a status and falls back to the grounded engine', async () => {
    const o = await placeOrder(A.customers[0], A.restaurants[0].id);
    const fake = fakeClaude((round) =>
      round === 0
        ? { tools: [{ name: 'get_order_status', input: { order_id: o.id } }] }
        : { final: { answer: 'Great news, your order is on the way (status: PICKED_UP)!', status_code: 'PICKED_UP', eta_minutes: 5 } },
    );
    setSupportClient(fake.client);
    const r = await ask(A.customers[0].token, 'where is my order?', o.id);
    expect(r.body.engine).toBe('rules');
    expect(r.body.status).toBe('PLACED');
    expect(r.body.grounding).toMatchObject({ replaced_llm_answer: true });
    expect(r.body.grounding.reason).toMatch(/PICKED_UP/);
    expect(r.body.answer).not.toMatch(/on the way/);
  });

  it('cannot be steered to another customer’s order through a tool call', async () => {
    const theirs = await placeOrder(A.customers[1], A.restaurants[0].id);
    const fake = fakeClaude((round) =>
      round === 0 ? { tools: [{ name: 'get_order_status', input: { order_id: theirs.id } }] } : { final: { answer: 'I could not find that order.', status_code: 'NONE', eta_minutes: -1 } },
    );
    setSupportClient(fake.client);
    const r = await ask(A.customers[0].token, `where is order ${theirs.id}`);
    expect(r.body.tool_calls[0]).toMatchObject({ ok: false, output: { error: expect.stringMatching(/different account/) } });
    expect(r.body.status).toBeNull();
  });
});
