# Tomato Live — Order Dispatch & Live Tracking Backend

Production-grade backend for a food delivery platform built with **NestJS**, **TypeScript**, **PostgreSQL**, **Prisma**, **Redis (GEO + Pub/Sub)**, **BullMQ**, and **Server-Sent Events (SSE)**.

It automatically dispatches the nearest eligible rider asynchronously when an order becomes `READY`, prevents duplicate assignments and rider capacity violations under extreme concurrency, verifies payment webhooks with HMAC-SHA256 + replay protection, streams real-time tracking & ETA over SSE, and provides tool-grounded AI order support.

---

## Live Deployment

- **Base URL**: https://tomato-live-api-5g5c.onrender.com
- **Swagger / OpenAPI Docs**: https://tomato-live-api-5g5c.onrender.com/docs
- **OpenAPI JSON Spec**: https://tomato-live-api-5g5c.onrender.com/docs-json
- **Health Check**: https://tomato-live-api-5g5c.onrender.com/api/health
- **Restaurants**: https://tomato-live-api-5g5c.onrender.com/api/restaurants

> **Note:** Hosted on Render's free tier. If the service has been idle, the first request may take ~30–60 seconds to wake up (cold start); subsequent requests respond in under 1 second.

---

## Architecture Overview

```
                    ┌──────────────────────────────────────────┐
                    │              REST + SSE API              │
                    │               (src/main.ts)              │
                    │  Auth · Orders · Payments · Riders ·     │
                    │  Tracking (SSE) · Support · Admin · Eval │
                    └───────────┬──────────────────┬───────────┘
                                │                  │
                    ┌───────────▼──────────┐  ┌────▼──────────────┐
                    │      PostgreSQL      │  │       Redis       │
                    │  Source of Truth     │  │  GEO (locations)  │
                    │  Row locks + partial │  │  SortedSet (seen) │
                    │  unique indexes +    │  │  Pub/Sub (SSE)    │
                    │  CHECK constraints   │  │  BullMQ queues    │
                    └───────────▲──────────┘  └────▲──────────────┘
                                │                  │
                    ┌───────────┴──────────────────┴───────────┐
                    │       Independent Dispatch Worker        │
                    │              (src/worker.ts)             │
                    │  BullMQ: dispatch-order · offer-timeout  │
                    │          offline-sweep (repeatable)      │
                    └──────────────────────────────────────────┘
```

### Why This Architecture Holds Under Load
1. **Zero synchronous dispatch**: Marking an order `READY` only updates PostgreSQL and pushes a job to BullMQ. HTTP latency stays fast regardless of rider fleet size.
2. **Defense-in-depth concurrency safety**: Redis locks are never relied on for correctness. All critical transitions live in PostgreSQL transactions with strict lock ordering (`orders` → `dispatch_offers` → `riders`), `SELECT ... FOR UPDATE`, atomic conditional `UPDATE`s, DB clock (`NOW()`) checks, partial unique indexes, and CHECK constraints.
3. **High-throughput GPS ingestion**: Rider pings hit Redis in a single pipelined round trip (`GEOADD` + `ZADD riders:seen` + `HSET` with TTL). PostgreSQL `last_seen_at` syncs are throttled via `SET ... EX 15 NX` so the first ping writes immediately and subsequent 5s pings avoid hammering the database.
4. **Multiplexed SSE Pub/Sub**: One shared Redis subscriber connection fans out live location, status, and ETA events to all connected SSE clients per order.
5. **Separated payment & restaurant acceptance**: A `payment.succeeded` webhook alone never moves an order to `ACCEPTED` unless restaurant acceptance is also recorded.

---

## Quick Start

### 1. Docker Compose (Recommended)

```bash
cp .env.example .env
docker compose up --build
```

Services started:
- **API**: `http://localhost:3000/api`
- **Swagger OpenAPI**: `http://localhost:3000/docs`
- **Health Check**: `http://localhost:3000/api/health`
- **Worker**: independent BullMQ background container (`node dist/worker`)
- **PostgreSQL**: `localhost:5432`
- **Redis**: `localhost:6379`

### 2. Local Development

```bash
npm install
cp .env.example .env
npx prisma generate
npx prisma migrate deploy
npm run prisma:seed

# Terminal 1: API
npm run start:dev

# Terminal 2: Independent Dispatch Worker
npm run start:worker:dev
```

---

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `NODE_ENV` | `development` | Environment mode (`development`, `production`, `test`) |
| `PORT` | `3000` | HTTP server port |
| `CORS_ORIGIN` | `*` | Allowed CORS origins (comma-separated or `*`) |
| `DATABASE_URL` | `postgresql://postgres:postgres@localhost:5432/tomato_live?schema=public` | PostgreSQL connection URL |
| `REDIS_URL` | `redis://localhost:6379` | Redis connection URL |
| `JWT_SECRET` | — | Secret key used to sign JWT tokens |
| `JWT_EXPIRES_IN` | `24h` | JWT expiration duration |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | HMAC-SHA256 signing secret for webhooks |
| `PAYMENT_WEBHOOK_TOLERANCE_SECONDS` | `300` | Max clock skew / age for webhook timestamps |
| `DISPATCH_RADIUS_KM` | `5` | Max radius for Redis `GEOSEARCH` rider lookup |
| `DISPATCH_OFFER_TIMEOUT_SECONDS` | `30` | Rider offer expiration window |
| `DISPATCH_MAX_RETRIES` | `10` | Controlled backoff retries when no rider is available |
| `RIDER_OFFLINE_AFTER_SECONDS` | `60` | Riders stale beyond this are excluded from dispatch |
| `RIDER_AVG_SPEED_KMH` | `25` | Default speed for ETA calculation |
| `GPS_SMOOTHING_ALPHA` | `0.7` | EMA smoothing factor for noisy GPS readings |
| `ENABLE_IN_PROCESS_WORKER` | `false` | Optional single-process worker mode |
| `ENABLE_EVAL_ENDPOINTS` | `true` | Enables `POST /api/eval/actors` |
| `AUTO_SEED` | `false` (`true` in `render.yaml`) | Runs idempotent seed automatically on container boot |
| `THROTTLE_TTL_SECONDS` | `60` | Global rate-limit window (auth endpoints keep stricter limits) |
| `THROTTLE_LIMIT` | `2000` | Global rate-limit max requests per window |
| `OPENAI_API_KEY` | *(empty)* | Optional LLM key for AI support synthesis |
| `OPENAI_MODEL` | `gpt-4o-mini` | OpenAI model when `OPENAI_API_KEY` is configured |

---

## Database Schema & Integrity Guarantees

Managed via Prisma (`prisma/schema.prisma`) plus explicit SQL constraints in `prisma/migrations/20261225000000_init/migration.sql`:

- **Tables**: `users`, `customers`, `restaurants`, `menu_items`, `riders`, `orders`, `order_items`, `payments`, `payment_events`, `idempotency_keys`, `dispatch_offers`, `rider_assignments`, `order_events`.
- **UUID primary keys** and `DECIMAL(12,2)` for all monetary values.
- **Database-enforced invariants**:
  - `uq_active_assignment_per_order`: partial unique index `ON rider_assignments (order_id) WHERE status = 'ACTIVE'` → impossible to assign two riders to the same order.
  - `uq_active_offer_per_order`: partial unique index `ON dispatch_offers (order_id) WHERE status = 'PENDING'` → at most one active offer per order.
  - `chk_riders_capacity_bounds`: `CHECK (capacity > 0 AND active_load >= 0 AND active_load <= capacity)` → mathematically impossible to violate rider capacity.
  - `payment_events_event_id_key`: unique index preventing duplicate payment webhook processing.
  - `uq_idempotency_user_key`: unique `(user_id, key)` index preventing duplicate order creation.

---

## Dispatch & Concurrency Protection

When an order transitions to `READY`:
1. The API commits `status = 'READY'` and enqueues a `dispatch-order` BullMQ job.
2. The independent worker runs `GEOSEARCH riders:locations FROMLONLAT <lng> <lat> BYRADIUS 5 km ASC WITHDIST`.
3. Candidates are filtered by Redis `riders:seen` (< 60s), PostgreSQL `is_online = true`, `last_seen_at`, `active_load < capacity`, and exclusion of riders who already timed out / rejected / received an offer on the order.
4. Inside a PostgreSQL transaction (`SELECT orders ... FOR UPDATE`), one `PENDING` offer is inserted with `expires_at = NOW() + INTERVAL '30 seconds'` (using DB clock).
5. A delayed BullMQ `offer-timeout` job (30s) is scheduled. If it fires while still `PENDING`, it marks the offer `EXPIRED` and immediately enqueues the next nearest eligible rider.
6. When a rider calls `POST /api/riders/:id/offers/:offerId/accept`:
   - Locks are acquired in fixed order: `orders` → `dispatch_offers` → `riders` (deadlock-free).
   - Expiration is enforced directly in SQL (`expires_at <= NOW()`), so late acceptances **always return HTTP 409** even if the timeout worker is delayed.
   - Capacity is reserved atomically:
     ```sql
     UPDATE riders
     SET active_load = active_load + 1
     WHERE id = $1 AND is_online = true
       AND last_seen_at >= NOW() - make_interval(secs => $2)
       AND active_load < capacity
     RETURNING id, capacity, active_load;
     ```
   - Capacity is released **exactly once** when the order transitions to `DELIVERED` or `CANCELLED` via `UPDATE rider_assignments SET status = 'RELEASED' WHERE order_id = $1 AND status = 'ACTIVE' RETURNING rider_id`.

---

## API Examples

### Authentication
```bash
# Login with seeded customer (password: password123)
curl -X POST http://localhost:3000/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"customer@tomatolive.local","password":"password123"}'
```

### Automated Eval Actor Creation (`ENABLE_EVAL_ENDPOINTS=true`)
```bash
curl -X POST http://localhost:3000/api/eval/actors \
  -H "Content-Type: application/json" \
  -d '{
    "riders": 100,
    "restaurants": 5,
    "customers": 20,
    "near": { "lat": 12.9716, "lng": 77.5946 },
    "rider_capacity": 2
  }'
```

### Create Order (Idempotent, Server-Side Total)
```bash
curl -X POST http://localhost:3000/api/orders \
  -H "Authorization: Bearer $CUSTOMER_TOKEN" \
  -H "Idempotency-Key: order-key-001" \
  -H "Content-Type: application/json" \
  -d '{
    "restaurant_id": "'"$RESTAURANT_ID"'",
    "delivery_latitude": 12.9784,
    "delivery_longitude": 77.6408,
    "items": [{ "name": "Butter Chicken", "quantity": 1, "unit_price": 250.00 }]
  }'
```

### Signed Payment Webhook (HMAC-SHA256)
Signed payload format: `<unix_timestamp>.<exact_raw_request_body>`
Header format: `X-Signature: t=<unix_timestamp>,v1=<hex_hmac_sha256>`

```bash
BODY='{"id":"evt_123","type":"payment.succeeded","data":{"order_id":"'"$ORDER_ID"'","amount":250.00}}'
TS=$(date +%s)
SIG=$(printf "%s.%s" "$TS" "$BODY" | openssl dgst -sha256 -hmac "whsec_aiopen_r2_test" -hex | awk '{print $2}')

curl -X POST http://localhost:3000/api/payments/webhook \
  -H "Content-Type: application/json" \
  -H "X-Signature: t=$TS,v1=$SIG" \
  -d "$BODY"
```

### Order Status Transitions
```bash
# Restaurant accepts (after payment succeeded) and marks READY (triggers async dispatch)
curl -X POST http://localhost:3000/api/orders/$ORDER_ID/status \
  -H "Authorization: Bearer $RESTAURANT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"status":"ACCEPTED"}'

curl -X POST http://localhost:3000/api/orders/$ORDER_ID/status \
  -H "Authorization: Bearer $RESTAURANT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"status":"READY"}'
```

### Rider Location, Offers & Acceptance
```bash
# Update location (writes to Redis GEO)
curl -X POST http://localhost:3000/api/riders/$RIDER_ID/location \
  -H "Authorization: Bearer $RIDER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"lat":12.9720,"lng":77.5950,"speed":24,"heading":90}'

# Check active offers
curl http://localhost:3000/api/riders/$RIDER_ID/offers \
  -H "Authorization: Bearer $RIDER_TOKEN"

# Accept offer
curl -X POST http://localhost:3000/api/riders/$RIDER_ID/offers/$OFFER_ID/accept \
  -H "Authorization: Bearer $RIDER_TOKEN"
```

### Real-Time SSE Order Tracking
```bash
curl -N http://localhost:3000/api/orders/$ORDER_ID/track \
  -H "Authorization: Bearer $CUSTOMER_TOKEN"
```
Emits: `connected`, `order.status`, `rider.location`, `order.eta`, `heartbeat`, and `order.delivered`.

### Grounded AI Support
```bash
curl -X POST http://localhost:3000/api/support/ask \
  -H "Authorization: Bearer $CUSTOMER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"order_id":"'"$ORDER_ID"'","question":"Why is my order late?"}'
```

---

## Testing & Simulation

```bash
# Unit tests (no DB/Redis required)
npm test

# Full integration & race-condition tests (requires live Postgres + Redis)
RUN_INTEGRATION_TESTS=true DATABASE_URL=... REDIS_URL=... npm run test:integration

# Production build
npm run build

# Dispatch simulator (100 riders, 200 orders, moving GPS, offer timeouts & verification)
API_BASE_URL=http://localhost:3000/api PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test npm run simulate
```

---

## Test Logins (after `npm run prisma:seed`)

All seeded accounts share the password **`password123`**:

| Role | Email | Notes |
|---|---|---|
| Admin | `admin@tomatolive.local` | Inspects orders, riders, dispatch stats, delay analytics |
| Customer | `customer@tomatolive.local` | Creates orders, tracks SSE, asks grounded AI support |
| Restaurant | `spice@tomatolive.local` | Spice Garden Kitchen (MG Road, Bengaluru) |
| Restaurant | `pizza@tomatolive.local` | Tomato Woodfire Pizza (Bengaluru) |
| Rider | `rider1@tomatolive.local` – `rider3@tomatolive.local` | Capacity 2 each |

For automated evaluation, `POST /api/eval/actors` (enabled with `ENABLE_EVAL_ENDPOINTS=true`) provisions arbitrary riders, restaurants, and customers with ready-to-use JWTs.

---

## Feature Status

| Area | Status | Notes |
|---|---|---|
| JWT auth + RBAC (customer / restaurant / rider / admin) | Complete | bcrypt hashing, ownership checks on every resource |
| Idempotent order creation + server-side total | Complete | Recursive SHA-256 request hash, ignores client-supplied `total` |
| Order state machine + audit log | Complete | Enforces legal transitions, returns `409` on illegal transitions |
| Separated payment & restaurant acceptance | Complete | `payment.succeeded` never auto-accepts without restaurant acceptance |
| HMAC-SHA256 webhook + replay protection | Complete | Raw body, `timingSafeEqual`, timestamp tolerance, unique `event_id` |
| Redis GEO rider tracking & 60s offline detection | Complete | Single pipelined write + throttled DB sync + repeatable sweep |
| Async BullMQ dispatch & 30s offer timeouts | Complete | Independent worker process (`src/worker.ts`), fairness check `active_load + pending < capacity` |
| Concurrency-safe offer acceptance & capacity release | Complete | Fixed lock ordering, DB `NOW()` expiry, partial unique indexes, CHECK bounds |
| Real-time SSE tracking & smoothed ETA | Complete | Multiplexed Redis Pub/Sub, EMA smoothing, explicit unavailable ETA |
| Tool-grounded AI support & delay classification | Complete | 5 real DB/Redis tools, 7 delay categories, deterministic fallback + optional LLM |
| Admin monitoring & delay analytics | Complete | Orders, riders, dispatch stats, queue metrics, active delay breakdown |
| OpenAPI / Swagger at `/docs` | Complete | 23 documented paths |
| Docker Compose (`api`, `worker`, `postgres`, `redis`) | Complete | Multi-stage Dockerfile, healthchecks, auto-migrate on boot |
| Simulator (`scripts/simulate-dispatch.ts`) | Complete | Verified: 100 riders / 200 orders, 0 duplicates, 0 capacity violations |
| Unit + Integration/Concurrency Tests | Complete | 56/56 unit + 3/3 live Postgres/Redis E2E tests passing |

---

## AI Usage Log

This project was built with AI coding assistance (Antigravity / Gemini) and verified end-to-end against real PostgreSQL, Redis, Docker Compose, Jest/Supertest, and the 100-rider/200-order simulator:

- **Architecture & Scaffolding**: Generated NestJS modular structure, Prisma schema, raw SQL migration with partial unique indexes and CHECK constraints, Dockerfile, Docker Compose, Swagger setup, and documentation.
- **Core Modules**: Implemented Auth, Orders, Payments (HMAC-SHA256 raw-body verification), Dispatch (BullMQ worker + concurrency-safe transactions), Riders (Redis GEO pipeline), Tracking (multiplexed SSE), Support (5 real tools + deterministic/optional-LLM synthesis), Admin, Eval, and Health modules.
- **Live Verification & Bug Fixes**:
  - Caught & fixed recursive canonical JSON hashing bug in `OrdersService` via unit tests.
  - Caught & fixed PostgreSQL `TIMESTAMP` vs `TIMESTAMPTZ` timezone bug (`+05:30` vs UTC `NOW()`) via live integration tests.
  - Caught & fixed offer head-of-line blocking under burst load (`active_load + pending_offers < capacity`) via the 100-rider/200-order simulator (reduced `409` conflicts from `502` to `0`).
  - Adjusted default `THROTTLE_LIMIT` to `2000`/min for automated load bursts while keeping strict limits on auth endpoints.
- **Verification**: Confirmed `npm test` (56/56), `RUN_INTEGRATION_TESTS=true npm run test:integration` (3/3), Docker Compose build/boot, Swagger `/docs`, SSE stream, and `npm run simulate` (`198/200` assigned with 34 simulated timeouts, `0` webhook failures, `0` 409s, `0` duplicates, `0` capacity violations).

---

## License

MIT
