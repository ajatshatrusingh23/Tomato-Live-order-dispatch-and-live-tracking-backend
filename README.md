# Tomato Dispatch

[![CI](https://github.com/ajatshatrusingh23/Tomato-Live-order-dispatch-and-live-tracking-backend/actions/workflows/ci.yml/badge.svg)](https://github.com/ajatshatrusingh23/Tomato-Live-order-dispatch-and-live-tracking-backend/actions/workflows/ci.yml)
![Node](https://img.shields.io/badge/node-24-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16-4169E1?logo=postgresql&logoColor=white)
![Redis](https://img.shields.io/badge/Redis-7-DC382D?logo=redis&logoColor=white)
[![License: MIT](https://img.shields.io/badge/license-MIT-yellow.svg)](LICENSE)

Backend for a food-delivery platform doing 50,000 orders a day in one city: when food is ready, the nearest free rider gets an offer within a second; no order ever goes to two riders, no rider ever carries more than their capacity, and customers watch the rider move live with an ETA that updates.

**Stack:** Node 24 · TypeScript · Fastify · PostgreSQL 16 · Redis 7 (GEO, presence, pub/sub, BullMQ) · Server-Sent Events · Claude (tool use) for support.

| | |
|---|---|
| API docs (OpenAPI 3.1) | `GET /docs` (UI), `GET /docs/json` |
| Live map | `GET /` (admin login) · `/?order=<id>&token=<jwt>` tracks one order |
| Tests | 67 tests, real Postgres + Redis, including the dispatch race suite (G1) |
| Simulator | `npm run simulate` — 100 moving riders, hundreds of orders, race injection, invariant audit (G2) |

- [Quick start](#quick-start)
- [Architecture](#architecture)
- [API contract](#api-contract)
- [Live tracking (SSE)](#live-tracking-sse)
- [Walkthrough answers](#walkthrough-answers): double assignment, late accepts, scaling location writes
- [Requirement map](#requirement-map)
- [Measured results](#measured-results)
- [Deployment](#deployment)

---

## Quick start

```bash
docker compose up -d db redis        # Postgres on :5435, Redis on :6380
cp .env.example .env
npm install
npm run dev                          # migrates on boot, serves http://localhost:3000
```

Everything in one command instead: `docker compose --profile full up --build`.

```bash
npm test                             # 67 tests against a throwaway database (tomato_test)
npm run simulate -- --riders 100 --orders 300 --duration 120
```

A two-minute tour with curl:

```bash
B=http://localhost:3000
A=$(curl -s -XPOST $B/api/eval/actors -H 'content-type: application/json' \
  -d '{"riders":3,"restaurants":1,"customers":1,"near":{"lat":12.9716,"lng":77.5946},"rider_capacity":2}')
C=$(echo $A | jq -r '.customers[0].token'); REST=$(echo $A | jq -r '.restaurants[0].id'); RT=$(echo $A | jq -r '.restaurants[0].token')

ORDER=$(curl -s -XPOST $B/api/orders -H "authorization: Bearer $C" -H 'idempotency-key: demo-1' \
  -H 'content-type: application/json' -d "{\"restaurant_id\":\"$REST\",\"items\":[{\"name\":\"Veg Burger\",\"quantity\":2}]}")
ID=$(echo $ORDER | jq -r .id); TOTAL=$(echo $ORDER | jq -r .total)

npm run -s sign-webhook -- $ID $TOTAL | sh            # signed payment.succeeded -> PAID + ACCEPTED
curl -s -XPOST $B/api/orders/$ID/status -H "authorization: Bearer $RT" -H 'content-type: application/json' -d '{"status":"READY"}'
curl -N "$B/api/orders/$ID/track?access_token=$C"     # watch the offer, assignment and pings arrive
```

## Architecture

One deployable with clear modules. `ROLE=all` (default) runs everything in one process; `ROLE=api` and `ROLE=worker` split HTTP and dispatch onto separately scaled instances with no code change.

```
                   ┌──────────────────────────── Fastify API ────────────────────────────┐
 customer ───────► │ orders ─► state machine ─┐      riders/location ─► Redis only       │
 restaurant ─────► │ payments/webhook (HMAC) ─┤      riders/offers   ─► accept / decline │
 rider ──────────► │ support/ask (tools)      │      tracking (SSE)  ◄─ Redis pub/sub    │
                   └──────────────────────────┼───────────────────────────────▲──────────┘
                          commit, then enqueue│                               │ PUBLISH
                                              ▼                               │
   PostgreSQL (source of truth)          BullMQ queue "dispatch"              │
   orders · offers · riders(load)   ◄──  dispatch worker  ─────────────────────┘
   payments · webhook_events             offer-timeout jobs (30 s) · rider-available
   order_events (timeline)               sweepers (leader-elected): offline riders,
                                         stale offers, stuck orders, surge per zone
   Redis: GEO index + latest fix + presence ZSET + tracking context + trails + rate limits
```

| Module | Responsibility |
|---|---|
| `orders` | Idempotent creation, server-side pricing, the state machine (`state-machine.ts` is pure and exhaustively tested), timeline |
| `payments` | Signature verification over raw bytes, replay protection, idempotent processing, mock provider |
| `riders` | Location ingestion (Redis only), presence and offline detection, offers API |
| `dispatch` | Candidate search (GEOSEARCH + capacity), route-insertion scoring and batching, offers with DB-enforced invariants, surge |
| `tracking` | Redis-cached tracking context, ETA model, SSE gateway |
| `support` | Tool layer over live data, Claude tool loop with grounding guard, deterministic engine, delay classifier |
| `ops` | Integrity audit, metrics, delay report, surge, live map stream |
| `eval` | The `/api/eval/actors` test hook |

Dispatch never runs inside an HTTP request. `POST /status READY` commits, then enqueues `dispatch-order`; the worker searches and creates an offer; a delayed `offer-timeout` job fires at 30 s. A leader-elected sweeper re-enqueues anything that slipped through (a crash between commit and enqueue, a lost job), so the queue is never the source of truth.

## API contract

All bodies are JSON. Auth is `Authorization: Bearer <JWT>` (HS256, roles `customer | restaurant | rider | admin`). Every error has the same shape:

```json
{ "error": { "code": "ILLEGAL_TRANSITION", "message": "Cannot move an order from PLACED to READY",
             "details": { "from": "PLACED", "to": "READY", "allowed": ["ACCEPTED", "CANCELLED"] }, "request_id": "..." } }
```

| Endpoint | Who | Notes |
|---|---|---|
| `POST /api/orders` | customer | **`Idempotency-Key` required.** Same key + body → same order (`Idempotent-Replayed: true`); same key + different body → `422 IDEMPOTENCY_KEY_REUSED`. Body: `restaurant_id`, `items[]` (`menu_item_id` or `name`, `quantity`), optional `delivery {lat,lng,address}` (defaults to the customer's saved location). Menu items are priced server-side. |
| `POST /api/orders/:id/status` | by role | `{"status": "...", "reason"?}`. Illegal → `409 ILLEGAL_TRANSITION`; wrong role → `403`; `ACCEPTED` before payment → `409 PAYMENT_REQUIRED`. Re-sending the current status is a `200` no-op. |
| `GET /api/orders/:id` | participants, admin | Order JSON with `id`, `status`, `total`, payment, dispatch state, live `eta`, timestamps, `allowed_transitions` |
| `GET /api/orders/:id/track` | participants | **SSE** live tracking (below) |
| `GET /api/orders/:id/eta`, `/events` | participants | JSON ETA snapshot; order timeline |
| `POST /api/riders/:id/location` | that rider | `{lat, lng, heading?, speed?, timestamp?}` every ~5 s |
| `GET /api/riders/:id/offers` | that rider | `{"offers": [{"offer_id", "order_id", "expires_at", "expires_in_s", "pickup", "dropoff", ...}]}` |
| `POST /api/riders/:id/offers/:offerId/accept` | that rider | `200` wins the order; `409 OFFER_EXPIRED` after 30 s; `409 OFFER_NOT_PENDING` if withdrawn; `404` for someone else's offer |
| `POST /api/riders/:id/offers/:offerId/decline` | that rider | Moves to the next rider immediately |
| `GET /api/riders/:id/offers/stream` | that rider | SSE push of `offer` / `offer_withdrawn` |
| `POST /api/payments/webhook` | provider | `X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>` |
| `POST /api/payments/mock/checkout` | customer | The mock provider calls the webhook above, signed, ~0.5 s later |
| `POST /api/support/ask` | any | `{"question", "order_id"?}` → grounded answer + every tool call made |
| `GET /api/ops/{integrity,metrics,delays,surge,live}` | admin | Invariant audit, latencies, delay classification, surge zones, live map stream |
| `POST /api/eval/actors` | test hook | Exactly the brief's shape. Enabled by `EVAL_ENABLED=true`. Riders spawn online near `near`; pass `"admin": true` to also get an admin token. |
| `POST /api/auth/register`, `/login`, `GET /api/auth/me` | — | Real accounts; an admin is seeded from `ADMIN_EMAIL`/`ADMIN_PASSWORD` |

**State machine.** `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`, plus `CANCELLED`:

| From | Allowed | By |
|---|---|---|
| PLACED | ACCEPTED (only once paid), CANCELLED | restaurant / system on payment; customer, restaurant, admin, system on payment failure |
| ACCEPTED | READY, CANCELLED | restaurant; customer, restaurant, admin |
| READY | PICKED_UP, CANCELLED | assigned rider; restaurant, admin |
| PICKED_UP | DELIVERED | assigned rider |
| DELIVERED, CANCELLED | — | terminal |

Payment success auto-accepts (`AUTO_ACCEPT_ON_PAYMENT=true`, the platform accepts on the restaurant's behalf; set it to `false` and the restaurant must accept). Either way the database refuses any accepted order without a successful payment (`CHECK paid_before_accept`). Cancelling a paid order marks it `REFUNDED` and frees the rider and any pending offer in the same transaction.

## Live tracking (SSE)

`GET /api/orders/:id/track` with `Authorization: Bearer <jwt>` or `?access_token=<jwt>` (browsers' `EventSource` cannot send headers). `GET /?order=<id>&token=<jwt>` is a ready-made map client.

| Event | When | `data` |
|---|---|---|
| `snapshot` | on connect | status, payment, rider `{id, lat, lng}`, pickup, dropoff, `eta` |
| `location` | every rider ping | `lat, lng, heading, speed_mps, recorded_at, eta` |
| `status` | every transition | `status, previous_status, rider_id, ...` |
| `assigned` | rider accepted | `rider_id` |
| `dispatch` | while searching | `state: OFFERED / SEARCHING / NO_RIDERS` |
| `eta` | every 10 s | recomputed ETA even without pings (prep countdown, waiting) |
| `end` | DELIVERED / CANCELLED | then the server closes the stream |

`: ping` comments every 15 s keep proxies from closing idle streams.

**ETA model** (`tracking/eta.ts`): stage-aware.

- Before pickup it is the remaining prep time, plus dispatch, the rider's approach and the drive.
- Once a rider is assigned it is the rider's actual route: an exhaustive search over stop orders, so a batched second order includes the first drop-off. Distances are haversine × 1.35 road factor; speed is the rider's EWMA speed from consecutive pings, clamped to 3–12 m/s, plus pickup and hand-over time.
- Successive estimates are blended (60 % new, 40 % "previous minus elapsed"), so one noisy ping can't make the countdown jump.
- Each ETA carries `late_by_seconds` against the time promised at checkout.

## Walkthrough answers

### How do you prevent double assignment?

Three layers, and the database is the one that matters:

1. **One lock order everywhere.** Every path that changes dispatch state (create offer, accept, decline, expire, cancel, deliver) locks the **order row first** (`SELECT … FOR UPDATE`), then the offer, then the rider. All dispatch work for one order is serialised, and a single global lock order means these paths cannot deadlock each other. Deadlocks and serialization failures from anything else are retried.
2. **Constraints make the bad states unrepresentable:**
   - `UNIQUE (order_id) WHERE status = 'PENDING'`: an order is offered to one rider at a time.
   - `UNIQUE (order_id) WHERE status = 'ACCEPTED'`: one winner, ever.
   - `orders.rider_id` is a single column, and a trigger forbids changing it once set, so an order is never handed from rider to rider.
   - `CHECK (active_orders + reserved <= capacity)` on riders.
3. **Capacity is reserved at offer time.** Making an offer does `reserved = reserved + 1 WHERE active_orders + reserved < capacity`, atomically. A rider can never hold more live offers plus orders than they can carry, so an accept can't overflow them. Accepting converts `reserved` into `active`; expiry, decline, cancellation and delivery give the slot back in the same transaction.

Proof on live data: `GET /api/ops/integrity` runs 11 invariant queries, including the peak historical load per rider computed from assignment and delivery timestamps. The race tests and the simulator end by asserting every check returns zero rows.

### What happens when a rider accepts after the timeout?

They get `409 OFFER_EXPIRED` with the expiry time, and the order has already moved to the next rider.

- Expiry is decided by the **database clock inside the locked accept transaction** (`expires_at <= now()`), not by whether the timeout job has run yet. A late accept loses even if the job is a few seconds behind.
- If the late accept is the first to notice, it performs the expiry itself (offer `EXPIRED`, the rider's slot released, order back to `SEARCHING`, re-dispatch enqueued) and then returns 409.
- The accept and the timeout job both take the order lock, so at the 30.000 s boundary exactly one of them wins. There is no state where both an expired offer and an assignment exist.
- That rider is skipped for this order for 5 minutes, unless nobody else is available.
- Offers already past their window never appear in `GET /offers`, and a sweeper closes any `PENDING` offer more than 2 s past expiry in case a timeout job was lost.

### How do location writes scale?

A ping touches **only Redis**, in two round trips: `HMGET` the previous fix, then one `MULTI` with `GEOADD` (nearest-rider index) + `HSET` (latest fix) + `ZADD` (presence) + `SMEMBERS` (active orders).

- **Postgres sees nothing per ping.** It is written only when a rider comes online or goes offline.
- **Fan-out to customers costs nothing for idle riders.** Only riders carrying orders publish anything. Their ETA is computed from a tracking context cached in Redis on each state change, so the hot path never reads Postgres.
- **Headroom.** 50k orders/day needs a few thousand riders; 10,000 riders pinging every 5 s is 2,000 pings/s, about 10–12k Redis ops/s. A single Redis handles 100k+ ops/s.
- **Past that**, shard the GEO and presence keys by zone (`geo:riders:{zone}`, Redis Cluster hash tags) and route pings by zone. Ingestion can also move behind a stream (Redis Streams / Kafka) with batched consumers. Nothing else changes, because dispatch already queries by location.
- **Offline detection is O(stale riders), not O(all riders).** The presence ZSET is scored by last ping, so the sweeper's `ZRANGEBYSCORE -inf (now-60s)` returns only the riders to remove. A Lua script removes them only if they are still stale, so a ping that lands mid-sweep never knocks a live rider offline. Their pending offers are withdrawn immediately rather than burning the rest of the 30 s. Each sweep also re-syncs Postgres's `online` flag from Redis presence, so a ping that races the sweeper can't leave a live rider marked offline.
- **Robustness:** out-of-order pings (older `timestamp`) are ignored, GPS jumps are capped when estimating speed, and pings are rate limited per rider.

### How does dispatch pick a rider?

1. `GEOSEARCH` the 3 km radius around the restaurant, then 6 km, then 10 km, until someone has spare capacity.
2. Drop riders whose last ping is more than 60 s old.
3. Score each remaining rider by **cheapest insertion into their current route**. For an idle rider that is "seconds until this order is delivered".
4. A rider already carrying an order is eligible only if the new order fits their route without delaying **either** order by more than 8 minutes. That is how two orders get batched onto one route (bonus).
5. Riders with an unanswered offer elsewhere are nudged down the list.

Under **surge** (zone demand/supply ≥ 1.5): search starts at the wider radius, the batching detour cap grows 1.5×, the longest-waiting orders get queue priority, and new orders' delivery fee is scaled by the zone multiplier (bonus). Surge is recomputed per ~5 km zone every couple of seconds (`GET /api/ops/surge`).

When nobody is free, the order backs off (1.5 s → 8 s) and is also re-tried the moment a rider frees a slot (delivery, decline, expiry, coming online).

### Payments

The webhook is verified over the **raw request bytes** (re-serialised JSON wouldn't match): parse `t`/`v1`, reject if `t` is more than 5 minutes away from now, then compare HMACs in constant time. Rotation-style headers with several `v1` values are accepted. Only then is the body parsed. In one transaction:

- `webhook_deliveries` (primary key = hash of the exact signature): a byte-identical re-send → `409 WEBHOOK_REPLAYED`.
- `webhook_events` (primary key = provider event id): a provider retry of the same event, re-signed with a fresh timestamp → `200 {"duplicate": true}` with no side effects.
- The business effect: mark `PAID`, accept the order, log the timeline. A crash can never apply it twice.

The amount must match the order total (major or minor units). A mismatch is recorded and the order stays unpaid. `payment.failed` cancels an unpaid order. Paying an already-cancelled order is recorded as needing a refund. An unknown order returns 404, so the provider retries later.

### AI support

`POST /api/support/ask` answers only from tool calls over live data: `list_my_orders`, `get_order_status`, `get_live_tracking`, `diagnose_delay`, `get_order_timeline`. All of them are scoped to the caller, so a customer can't read another customer's order even by pasting its id into the question.

- **With `ANTHROPIC_API_KEY`:** Claude (`claude-opus-5-5`, low effort, server-side refusal fallback) drives the tool loop and must finish with structured JSON `{answer, status_code, eta_minutes}`. A **grounding guard** rejects the answer if `status_code` differs from what the tools returned, if the text mentions a different status code, or if the ETA is far from the tracking tool's. A rejected answer is replaced by the deterministic engine's, and the response says so (`grounding.replaced_llm_answer`).
- **Without a key:** a deterministic engine runs the same tools and builds the answer from their outputs.

Every response includes `status`, `eta_minutes`, `is_late`, `delay_reason` and the full `tool_calls` trace.

**Delay classification for ops** (`support/delay.ts`) is deterministic and evidence-based, from the order's own timeline:

- `PAYMENT_PENDING`, `RESTAURANT_ACCEPTANCE_SLOW`
- `KITCHEN_DELAY` (prep vs the restaurant's usual)
- `NO_RIDER_AVAILABLE` vs `OFFERS_NOT_ACCEPTED`
- `RIDER_FAR_FROM_RESTAURANT`, `RIDER_SLOW_TO_PICKUP`, `RIDER_GPS_STALE`, `RIDER_STATIONARY` (from the position trail)
- `BATCHED_DELIVERY`, `HIGH_DEMAND`, `LONG_DISTANCE`

Each reason carries minutes attributed and the evidence string. `GET /api/ops/delays` lists late orders and counts by primary cause. The classification is stored on the order when it is delivered.

## Requirement map

| Req | Where |
|---|---|
| M1 auth, roles, validation, errors | `lib/auth.ts` (JWT, `requireRole` runs before body validation, so 401 comes before 400), TypeBox schemas, `app.ts` error handler, `lib/errors.ts` |
| M2 state machine, idempotency | `orders/state-machine.ts`, `orders/service.ts`, `UNIQUE (customer_id, idempotency_key)` |
| M3 locations, offline at 60 s | `riders/location.ts`, `riders/presence.ts` |
| M4 dispatch, 30 s, race safety | `dispatch/*`, constraints in `migrations/001_init.sql` |
| M5 live tracking + ETA | `tracking/*` |
| M6 signed, idempotent payments | `payments/*` |
| M7 grounded AI support + delay reasons | `support/*` |
| G1 race tests | `tests/dispatch.test.ts`, plus concurrency cases in `orders`/`payments` tests |
| G2 simulator | `scripts/simulate.ts` |
| Bonus | batching (`dispatch/routing.ts` insertion), surge (`dispatch/surge.ts`), rate limiting (`lib/rate-limit.ts`, Redis, per user), live ops map (`public/index.html`) |

## Measured results

Clean run of the evaluators' scenario: `npm run simulate -- --riders 100 --orders 300 --duration 120` against one process (`ROLE=all`) on a MacBook, with Postgres and Redis in Docker (2026-12-27). Raw output: [`docs/simulation-300-orders.json`](docs/simulation-300-orders.json).

| Metric | Result |
|---|---|
| Orders | 300 placed in 120 s (2.5/s), **300 / 300 delivered** (317 s wall clock) |
| Double assignments | **0** (simulator's view of every accept, and the server audit) |
| Rider capacity violations | **0**, including the historical peak load per rider |
| Server integrity audit | **11 / 11 checks with zero violations** |
| READY → first offer | p50 **12 ms**, p95 2.1 s (the tail is orders waiting for a rider to free up) |
| READY → rider assigned | p50 1.5 s, p95 30.6 s (includes the simulated rider's 0.1–1.5 s reaction time; the p95 is orders whose first offer was deliberately ignored and timed out after 30 s) |
| Rider ping → customer's SSE `location` event | p50 **5 ms**, p95 9 ms |
| Location pings ingested | 6,245 (every rider every 5 s, Redis only) |
| Races injected | 607 accept requests for 300 wins (307 duplicate concurrent accepts answered idempotently) · 623 attempts to accept another rider's offer (all 404) · 60 concurrent duplicate order creations (all de-duplicated) · 15 ignored offers (expired at 30 s and moved on) · 18 declines |
| HTTP errors | 0 × 5xx, 0 × 429 |

Simulated travel is fast-forwarded (60 m/s) so deliveries fit into minutes. ETA quality is covered by the tracking tests, where speed is realistic.

An earlier run was interrupted when the laptop slept for 23 minutes mid-load. Every live offer expired at once and client sockets dropped, and the run still finished with zero integrity violations; the one order left unpaid had lost its webhook request to the dropped network. That run's latencies are not reported.

Test suite: 67 tests in about 14 s (`npm test`).

## Deployment

The repo includes a `Dockerfile` (multi-stage, non-root, healthcheck) and a Render Blueprint (`render.yaml`: web service + Postgres + Redis with `noeviction`). Migrations run on boot under an advisory lock.

Required environment on the deployment:

| Var | Value |
|---|---|
| `EVAL_ENABLED` | `true` (turns on `/api/eval/actors`) |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` |
| `DATABASE_URL`, `REDIS_URL` | from the platform |
| `JWT_SECRET` | long random string |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | ops login for `/api/ops/*` and the live map |
| `ANTHROPIC_API_KEY` | optional: enables the Claude support agent |
| `PUBLIC_BASE_URL` | the public URL (used by the mock payment provider to call the webhook) |

Use an always-on instance during evaluation: free tiers that sleep add a ~50 s cold start.

## Tests

`npm test` creates a fresh `tomato_test` database, flushes Redis DB 1, boots the real server and worker in-process and runs:

- `unit`: every illegal state transition, signature edge cases, route planning and batching feasibility, ETA monotonicity, delay classification, grounding guard
- `orders`: auth/roles/errors, idempotency (25 concurrent retries → 1 order), state machine over HTTP, cancellation rules, rate limiting
- `payments`: forged, tampered, stale, replayed, retried, 20 concurrent deliveries, amount mismatch, failure, mock provider
- `dispatch` (G1): nearest rider, 30 parallel dispatchers → 1 offer, 20 concurrent accepts → 1 winner, capacity under contention, 12 riders × 30 orders greedy race, late accept, DB-clock expiry, decline, offline sweep, batching, retry when nobody is free; ends with the integrity audit
- `tracking`: SSE snapshot → assigned → location events with a falling ETA → end
- `support`: grounded answers, late-order explanation, cross-customer isolation, the Claude loop with a scripted fake API (a correct answer passes, an invented status is replaced)

## Limitations and next steps

- Road distance is haversine × 1.35. A routing engine (OSRM/Valhalla) would sharpen ETAs and batching.
- Batching considers riders' current orders at offer time; it doesn't hold an order back to wait for a batch partner.
- Surge zones are a fixed ~5 km grid; H3 cells would be the production choice.
- The Claude support path is covered by tests against a scripted fake of the Messages API. With a real key it runs the same loop.

## License

[MIT](LICENSE)
