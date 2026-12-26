# 02 — System Architecture

## Context

```mermaid
flowchart TB
    Client[Browser / API client] -->|HTTPS| CF[Cloudflare edge<br/>TLS, WAF, caching]
    CF -->|Cloudflare Tunnel<br/>no inbound ports| Edge[Nginx edge<br/>127.0.0.1:8080]

    Edge -->|/ , /dashboard , /assets| FE[Frontend<br/>Nginx static SPA]
    Edge -->|/api/* , /health , /metrics| API1[Fastify app1]
    Edge -->|/api/* , /health , /metrics| API2[Fastify app2]
    Edge -->|/:code catch-all| API1
    Edge -->|/:code catch-all| API2

    API1 --> PG[(PostgreSQL 16)]
    API2 --> PG
    API1 --> Redis[(Redis 7)]
    API2 --> Redis

    Worker[Background worker] --> PG
    Worker --> Redis

    Redis -.->|Pub/Sub invalidation| API1
    Redis -.->|Pub/Sub invalidation| API2
    Redis -.->|Streams events| Worker

    Migrate[migrate job] --> PG
```

The detailed original diagram is available at
[assets/system-architecture.svg](assets/system-architecture.svg).

## Components

| Component | Responsibility | Key implementation |
| --- | --- | --- |
| **Cloudflare** | TLS termination, DDoS/WAF, optional edge cache, tunnel ingress | Configured outside the repo; tunnel container included under the `tunnel` Compose profile |
| **Nginx edge** | Route SPA, API, health, metrics and short codes; keepalive to both API replicas; security headers; compression | `nginx/nginx.conf` |
| **Frontend** | Static React SPA served by its own Nginx image | `frontend/` |
| **API (app1/app2)** | Public shortening, redirects, auth, link management, stats, health, metrics | `backend/src/server.js`, routes, services |
| **Worker** | Outbox relay, click analytics aggregation, lifecycle events, expiry cleanup, auth token purge, stale-message reclaim | `backend/src/workers/worker.js` |
| **PostgreSQL** | Source of truth for links, users, sessions, tokens, outbox and analytics | Migrations `001`–`003` |
| **Redis** | Shared L2 cache, negative/gone markers, distributed rate limits, event Streams, dead letters, Pub/Sub invalidation | `ioredis` |
| **Migrate job** | Applies migrations once before the API starts, using an advisory lock | `backend/src/db/migrate.js` |

## Request routing at the edge

| Path | Upstream | Notes |
| --- | --- | --- |
| `/` | frontend | SPA landing page |
| `/dashboard` | frontend | SPA route (not a short code) |
| `/login`, `/register`, `/forgot-password`, `/reset-password`, `/verify-email` | frontend | Explicit regex so auth pages never collide with short codes |
| `/assets/*` | frontend | Immutable, one-year cache |
| `/api/*` | API pool | `least_conn`, keepalive 64, 3 failures / 10 s ejection |
| `/health`, `/health/*` | API pool | Access logging disabled |
| `/metrics` | API pool | Rejected at the edge unless a credential header/bearer is present; API validates it again |
| `/:code` | API pool | Catch-all registered last in Fastify |

## Redirect critical path

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant N as Nginx
    participant A as Fastify API
    participant L1 as L1 LRU
    participant R as Redis L2
    participant P as PostgreSQL

    B->>N: GET /abc1234
    N->>A: proxy (keepalive)
    A->>A: validate code format
    A->>L1: lookup
    alt L1 hit
        L1-->>A: destination URL
    else L1 miss
        A->>R: MGET gone / negative / url
        alt L2 hit
            R-->>A: URL or marker
        else L2 miss
            A->>A: circuit breaker + single-flight
            A->>P: SELECT by short_code
            P-->>A: row or none
            A->>L1: populate synchronously
            A-)R: SETEX + delete markers (best effort)
        end
    end
    A-)A: enqueue click in memory buffer
    A-->>B: 302 Location + no-store + noindex
```

Properties:

- The redirect never awaits analytics. Click events enter an in-memory buffer
  and are flushed in batches.
- L2 writes are fire-and-forget; the current instance's L1 is always updated.
- Unknown codes are negatively cached, disabled/expired codes are cached as
  "gone" with the reason, so repeat traffic avoids PostgreSQL.
- Expiry is checked **again** on the authoritative DB row; cache TTL is only an
  optimisation, not the source of truth.
- `Cache-Control: private, no-cache, no-store, must-revalidate` and
  `X-Robots-Tag: noindex` prevent intermediaries and crawlers from pinning a
  short link.

## Link creation

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant A as Fastify API
    participant P as PostgreSQL
    participant R as Redis
    participant W as Worker
    participant S as Redis Streams

    C->>A: POST /api/shorten { url, expiresAt?, customAlias? }
    A->>A: optional session lookup (owner if signed in)
    A->>A: validate URL, alias, expiry
    A->>P: BEGIN
    A->>P: INSERT urls
    A->>P: INSERT outbox(link_created)
    A->>P: COMMIT
    A->>R: SETEX url:<code> (best effort)
    A-->>C: 201 { shortCode, shortUrl, owned }

    loop every 5 s
        W->>P: claim outbox FOR UPDATE SKIP LOCKED
        W->>S: XADD link_created
        W->>P: mark published
    end
    W->>S: XREADGROUP
    W->>P: lifecycle handler / ack
```

Random codes are retried on unique-constraint collisions (up to 5). A custom
alias is attempted exactly once and returns `409` on collision. URL insert and
outbox insert share one transaction, so an event is never published for a link
that was rolled back.

## Update, retarget and disable

1. Validate the requested changes and scope them to the owner (`user_id`) or to
   the operator key (global).
2. In one transaction, update `urls` and insert an outbox event
   (`link_updated` / `link_disabled`).
3. After commit: delete the L2 entry, publish a Pub/Sub invalidation so every
   instance evicts its L1, then repopulate the new destination (for updates).
4. The redirect path immediately serves the new target; if an invalidation is
   lost, the bounded L1 TTL (60 s ± 10%) limits staleness.

Disabling is a soft delete: status becomes `disabled`, the row remains for
history, and redirects return `410 Gone`.

## Two-level cache

| Layer | Implementation | Defaults |
| --- | --- | --- |
| L1 | In-process LRU (`lru-cache`) | 20,000 positive entries, 60 s TTL (jittered); 10,000 negative entries, 30 s; gone markers 30 s |
| L2 | Redis strings | `url:<code>` 3,600 s (jittered ±10%); `url:neg:<code>` 60 s; `url:gone:<code>` 60 s |

Additional controls:

- **Single-flight** deduplicates concurrent misses for the same code within one
  instance, so a cold popular link causes one DB query, not hundreds.
- **TTL jitter** prevents synchronized expiry storms.
- **Pub/Sub invalidation** channel `url_shortener:cache_invalidation` evicts L1
  on update/disable/expire. Because Pub/Sub does not replay, L1 always has a
  bounded TTL as the fallback.
- **Negative caching** makes scanning traffic cheap; invalid codes return `404`
  without touching PostgreSQL.
- **Gone caching** preserves the `410` reason (`disabled` vs `expired`).

## Analytics and event pipeline

```mermaid
flowchart LR
    R[Redirect] -->|enqueue, never awaited| Buf[In-memory buffer<br/>max 250 / flush 100 ms]
    Buf -->|pipeline XADD| S[(Redis Stream<br/>url_shortener:events)]
    S -->|XREADGROUP batch 100| W[Worker]
    W -->|3 set-based statements| P[(PostgreSQL)]
    W -->|ack| S
    W -->|fail 3x| D[(Dead-letter stream)]
    Reclaim[XAUTOCLAIM every 30 s] --> W
    Outbox[(PostgreSQL outbox)] -->|relay every 5 s| S
```

- Click events carry the code, destination, timestamp, referrer host, coarse
  device class, optional `CF-IPCountry`, and request ID. Full referrer URLs and
  IP addresses are **not** stored for analytics.
- The worker aggregates a batch by `(short_code, day)` and writes
  `click_analytics`, `click_breakdown` and `urls.click_count` in three
  set-based statements inside one transaction. N events become 3 queries.
- Delivery is at-least-once. Lifecycle handlers are idempotent. Click counters
  are additive, so a redelivered batch can double-count; the retry budget (3)
  bounds how often that can happen, and exact-once analytics would require an
  event-ID dedupe table.
- After `QUEUE_MAX_RETRIES` (3) failures an event moves to
  `url_shortener:events:dead` with the original ID, reason and fields.
- `XAUTOCLAIM` reclaims messages left pending by a crashed worker after 60 s
  idle.
- The worker uses a **dedicated blocking Redis connection** for
  `XREADGROUP BLOCK`, so a parked read cannot starve `XADD`/`XACK` on the shared
  client or trip its 1 s command timeout.

## Background schedules

| Task | Interval | Behaviour |
| --- | --- | --- |
| Outbox relay | 5 s | Claims up to 50 unpublished events, publishes to Streams, marks published; releases the claim and increments retries on failure |
| Expiry cleanup | 60 s | Marks up to 100 active links with `expires_at <= NOW()` as `expired`, invalidates caches and publishes invalidation |
| Auth purge | 1 h | Deletes expired sessions and expired/used auth tokens |
| Stale reclaim | 30 s | `XAUTOCLAIM` up to 100 messages idle ≥ 60 s |
| Worker liveness | 30 s window | `/health/live` returns `503 stalled` if the consume loop has not completed within 30 s |

## Failure modes and degradation

| Failure | Effect | Mitigation |
| --- | --- | --- |
| Redis unavailable | L2 misses, no distributed rate limit, click events dropped while disconnected | Redirect falls back to PostgreSQL. Rate limiting fails **open** (`skipOnError`) to avoid a total outage. Readiness stays green because Redis is optional. L1 still absorbs hot traffic. |
| PostgreSQL unavailable | Redirect cannot resolve uncached codes; management/auth fail | Circuit breaker opens after 5 consecutive failures for 5 s, then allows one half-open probe. Returns `503` with `Retry-After: 2`. Cached redirects still work. Readiness returns `503`. |
| One API replica down | Nginx `least_conn` reroutes | `max_fails=3 fail_timeout=10s`; container health check uses `/health/ready` |
| Worker down | Outbox and click events accumulate | Streams retain events; another worker (or the restarted one) consumes them; expiry cleanup pauses but redirect checks expiry on DB reads |
| Nginx down | Whole site unreachable | Container restart policy; Cloudflare returns 502 until healthy |
| Frontend down | SPA unavailable | Redirects and API continue to serve |
| Event poison message | Infinite retries would block progress | Dead-letter after 3 attempts; offsets are acknowledged |
| Overload | Event loop delay, memory or ELU above threshold | `@fastify/under-pressure` sheds load with `503` and `Retry-After` |

## Scalability model

- **Stateless API.** Adding replicas requires no coordination beyond the shared
  Redis and PostgreSQL. Sessions live in PostgreSQL; L1 is per instance and
  invalidated via Pub/Sub.
- **Read path.** Mostly L1, then Redis, then a single indexed primary-key lookup.
  PostgreSQL is protected by single-flight and negative caching.
- **Write path.** Shortening is one transaction with two inserts. Outbox relay
  and analytics are isolated in the worker.
- **Connection budgets.** API pool `PG_POOL_MAX=20`, worker pool `max=5`.
  Nginx keeps up to 64 idle upstream connections.
- **Vertical limits.** The redirected hot path is CPU-light; the practical
  bottleneck is Redis/PostgreSQL network latency and Nginx TLS/tunnel capacity.
- **Horizontal next step.** Run multiple worker replicas (same consumer group
  distributes messages), add PostgreSQL read replicas for management queries,
  and move the edge cache to Cloudflare for very hot codes.

## Source map

| Concern | File |
| --- | --- |
| Server composition, CORS, helmet, under-pressure, error shape | `backend/src/server.js` |
| Configuration and production validation | `backend/src/config.js` |
| Redirect handler, circuit breaker wiring | `backend/src/routes/redirect.js` |
| Shorten handler and ownership resolution | `backend/src/routes/shorten.js` |
| Management and statistics | `backend/src/routes/links.js` |
| Auth endpoints | `backend/src/routes/auth.js` |
| Password/session/token/OAuth account logic | `backend/src/services/auth-service.js` |
| Provider authorization and profile exchange | `backend/src/services/oauth-service.js` |
| Cache orchestration | `backend/src/services/cache-service.js` |
| L1 LRU | `backend/src/cache/lru-cache.js` |
| Pub/Sub invalidation | `backend/src/cache/invalidation.js` |
| Event buffering and Streams | `backend/src/services/queue-service.js` |
| Worker loops | `backend/src/workers/worker.js` |
| Click aggregation | `backend/src/workers/analytics-handler.js` |
| Expiry cleanup | `backend/src/workers/cleanup-handler.js` |
| Health and readiness | `backend/src/routes/health.js` |
| Prometheus metrics | `backend/src/plugins/metrics.js` |
| Edge routing | `nginx/nginx.conf` |
| Topology | `docker-compose.yml` |
