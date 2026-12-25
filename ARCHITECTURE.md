# Tomato Live — Architecture

## 1. System Diagram

```mermaid
flowchart LR
  subgraph Clients["Clients & Automated Evaluator"]
    C[Customer / Admin]
    R[Restaurant]
    D[Rider]
    P[Payment Provider Webhook]
  end

  subgraph API["API Service (NestJS — src/main.ts)"]
    AUTH[AuthModule<br/>JWT + RBAC]
    ORD[OrdersModule<br/>State Machine + Idempotency]
    PAY[PaymentsModule<br/>HMAC-SHA256 + Replay Guard]
    RID[RidersModule<br/>GPS Ingestion]
    TRK[TrackingModule<br/>SSE + Multiplexed Pub/Sub]
    SUP[SupportModule<br/>Tool-Grounded AI Support]
    ADM[AdminModule<br/>Stats + Delay Analytics]
    EVAL[EvalModule<br/>/eval/actors]
  end

  subgraph Worker["Independent Worker (src/worker.ts)"]
    BW[BullMQ DispatchWorker<br/>dispatch-order · offer-timeout · offline-sweep]
  end

  PG[(PostgreSQL<br/>Source of Truth)]
  RD[(Redis<br/>GEO · Seen ZSET · Pub/Sub · BullMQ)]

  C & R & D --> API
  P -->|X-Signature HMAC| PAY
  API --> PG
  API --> RD
  ORD -->|enqueue dispatch-order| RD
  RD -->|consume jobs| BW
  BW -->|GEOSEARCH + ZSCORE| RD
  BW -->|FOR UPDATE txns| PG
  BW -->|publish events| RD
  RD -->|Pub/Sub fan-out| TRK
  TRK -->|SSE text/event-stream| C
```

## 2. Dispatch & Concurrency Flow

```mermaid
sequenceDiagram
  participant Rest as Restaurant
  participant API as Orders API
  participant PG as PostgreSQL
  participant Q as BullMQ (Redis)
  participant W as Dispatch Worker
  participant Rider as Rider

  Rest->>API: POST /api/orders/:id/status { status: "READY" }
  API->>PG: TX: UPDATE orders SET status='READY', ready_at=NOW()
  API->>Q: enqueue dispatch-order (async — HTTP returns immediately)
  Q->>W: dispatch-order job
  W->>Q: GEOSEARCH riders:locations (5km) + ZSCORE riders:seen (<60s)
  W->>PG: TX: FOR UPDATE order & rider, verify active_load + pending < capacity
  W->>PG: INSERT dispatch_offers (status='PENDING', expires_at=NOW()+30s)
  W->>Q: schedule delayed offer-timeout (30s)
  Rider->>API: POST /api/riders/:id/offers/:offerId/accept
  API->>PG: TX: Lock order → offer → rider (fixed order, deadlock-free)
  API->>PG: Verify expires_at > NOW(), atomic active_load + 1 <= capacity
  API->>PG: INSERT rider_assignments (ACTIVE) + UPDATE orders.rider_id
  API-->>Rider: 200 OK (or 409 on expired / full / already assigned)
```

## 3. Data Model

All primary keys are **UUID**s, all monetary fields use **`DECIMAL(12,2)`**, and all timestamps use **`TIMESTAMPTZ(3)`** (preventing timezone drift between Node.js UTC and PostgreSQL `NOW()`).

| Table | Purpose | Key Constraints & Indexes |
|---|---|---|
| `users` | Auth credentials & role (`customer`, `restaurant`, `rider`, `admin`) | Unique `email`; index on `role` |
| `customers` | Customer profile linked 1:1 to `users` | Unique `user_id` |
| `restaurants` | Restaurant profile & WGS-84 coordinates | Unique `user_id` |
| `menu_items` | Authoritative server-side item pricing | Index on `restaurant_id` |
| `riders` | Fleet capacity, load, online state, last ping | `CHECK (capacity > 0 AND active_load >= 0 AND active_load <= capacity)`; index `(is_online, last_seen_at)` |
| `orders` | Core order state, server total, lifecycle timestamps | `CHECK (total >= 0)`; indexes on `(customer_id, created_at)`, `(restaurant_id, status)`, `(rider_id, status)`, `(status, created_at)` |
| `order_items` | Line items persisted per order | `CHECK (quantity > 0 AND unit_price >= 0)` |
| `payments` | Payment state per order | Unique `order_id`; index on `status` |
| `payment_events` | Webhook replay protection ledger | Unique `event_id` |
| `idempotency_keys` | Cached order creation responses | Unique `(user_id, key)` + recursive SHA-256 `request_hash` |
| `dispatch_offers` | 30s rider offers (`PENDING`, `ACCEPTED`, `REJECTED`, `EXPIRED`, `CANCELLED`) | **Partial unique index** `uq_active_offer_per_order` on `(order_id) WHERE status = 'PENDING'` |
| `rider_assignments` | Rider-order assignment records (`ACTIVE`, `RELEASED`) | **Partial unique index** `uq_active_assignment_per_order` on `(order_id) WHERE status = 'ACTIVE'` |
| `order_events` | Append-only audit & AI support timeline | Indexes on `(order_id, created_at)` and `(event_type, created_at)` |

### Redis Key Design

| Key | Type | Purpose |
|---|---|---|
| `riders:locations` | GEO (Sorted Set) | Latest smoothed coordinates (`GEOADD` / `GEOSEARCH`) |
| `riders:seen` | Sorted Set | Last-seen epoch ms per rider for O(log N) 60s offline filtering |
| `riders:loc:<riderId>` | Hash (TTL 300s) | Latest `lat`, `lng`, `heading`, `speed`, `updatedAt`, `lastSeenMs` |
| `riders:db_sync:<riderId>` | String (EX 15 NX) | Throttles DB `last_seen_at` syncs while writing immediately on first ping |
| `riders:active_orders:<riderId>` | Set | Fast fan-out of GPS updates to active assigned orders |
| `order:events:<orderId>` | Pub/Sub channel | Live SSE updates (`order.status`, `rider.location`, `order.eta`, `order.delivered`) |
| `rider:offers:<riderId>` | Pub/Sub channel | Real-time offer notifications |

## 4. Key Engineering Trade-offs

| Decision | Chosen Approach | Alternative Considered | Rationale |
|---|---|---|---|
| **Correctness guarantee** | PostgreSQL transactions + `FOR UPDATE` + partial unique indexes + `CHECK` constraints | Redis distributed locks (Redlock) | Redis locks can expire during GC pauses/network blips; DB constraints make duplicate assignments and capacity violations mathematically impossible. |
| **Dispatch execution** | Async BullMQ worker (`src/worker.ts`) | Synchronous dispatch inside `POST /orders/:id/status` | Keeps HTTP tail latency flat regardless of fleet size and cleanly supports retries, backoff, and 30s delayed offer expiration. |
| **Over-offering prevention** | Check `active_load + pending_offers < capacity` under row lock | Check `active_load < capacity` only | Prevents head-of-line blocking during bursts (discovered in 100-rider/200-order simulation: dropped 409 conflicts from `502` to **`0`**). |
| **High-frequency GPS writes** | Pipeline to Redis GEO + throttle PostgreSQL `last_seen_at` every 15s (`SET NX EX 15`) | Write every 5s ping to PostgreSQL | Eliminates write amplification at 50k orders/day while keeping first pings instant and DB timestamps well inside the 60s offline window. |
| **Realtime transport** | SSE + single multiplexed Redis Pub/Sub subscriber | WebSockets / 1 Redis connection per client | Unidirectional tracking fits SSE natively (auto-reconnect, HTTP/2 friendly); multiplexing prevents Redis connection exhaustion. |
| **Timestamps** | `TIMESTAMPTZ(3)` everywhere + DB `NOW()` checks | `TIMESTAMP(3)` without timezone | Eliminates timezone drift when app runs UTC and PostgreSQL runs a local timezone (caught during live testing on `+05:30`). |
| **AI Support grounding** | Deterministic tool engine over live DB/Redis + optional OpenAI synthesis | Free-form LLM prompt | Guarantees factual status, location, ETA, and delay classification with zero hallucinations even when no LLM key is configured. |
| **Single-service cloud option** | `ENABLE_IN_PROCESS_WORKER=false` default (separate container in Docker Compose) | Always embedded worker | Production runs independent worker containers; single-instance free cloud tiers can toggle `ENABLE_IN_PROCESS_WORKER=true` while keeping BullMQ fully async. |
