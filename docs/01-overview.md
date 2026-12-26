# 01 — Project Overview

## What the platform is

A production-oriented URL redirection service. Anyone can shorten a link from
the landing page without an account. Signed-in users additionally get a private
dashboard with link history, ownership, expiry control, retargeting, disabling
and click analytics. Operators keep a global API key for automation.

The system is built to answer one question extremely fast — *"where does this
short code go?"* — while keeping account and analytics work off that critical
path.

## Product goals

1. **Fast redirects.** A cached redirect should be served in single-digit
   milliseconds of application time and must not wait for analytics writes.
2. **Scale horizontally.** API instances are stateless; cache state is shared
   through Redis and invalidated across instances with Pub/Sub.
3. **Degrade gracefully.** If Redis fails, redirects fall back to PostgreSQL.
   If PostgreSQL fails, a circuit breaker fails fast with `503` and
   `Retry-After` instead of queueing work.
4. **Safe accounts.** Opaque cookie sessions, hashed passwords and tokens,
   verified provider emails, and owner-scoped data access by default.
5. **Operable on a free VM.** The whole stack runs with Docker Compose behind a
   Cloudflare Tunnel; no inbound ports are required on the host.

## Non-goals

- Billing, plans or usage quotas beyond rate limits.
- Teams, organizations or role hierarchies. A user owns their links; the
  operator key is all-or-nothing.
- Custom short domains per user.
- A/B testing, geo-routing or link cloaking.
- Making money from anonymous links: they deliberately have no owner.

## Personas and journeys

### Anonymous visitor

1. Opens `/`, pastes a destination URL, optionally chooses an alias and expiry.
2. Receives a short URL and a QR code immediately.
3. The link works forever unless it expires; it does **not** appear in any
   dashboard and cannot be managed later.
4. Following a link returns `302` to the destination.

### Registered user

1. Registers with email/password or signs in with Google/GitHub.
2. Every link created while signed in is stored with `user_id` and appears in
   `/dashboard`.
3. Can search and filter their history, view 30-day click series and breakdowns,
   copy the short URL or QR code, change the destination, set or clear expiry,
   and disable a link.
4. Only sees and mutates their own links. Another user's code returns `404`,
   not `403`, to avoid confirming existence.

### Operator / automation

1. Calls management endpoints with `Authorization: Bearer <ADMIN_API_KEY>` or
   `X-API-Key`.
2. Has global scope: can list, inspect, retarget and disable any link and read
   platform-wide statistics.
3. Can scrape `/metrics` when `METRICS_TOKEN` is configured and presented.

## Feature summary

| Area | Capabilities |
| --- | --- |
| Public shortening | URL validation, random 7-character codes, custom aliases, optional expiry, duplicate-alias `409`, reserved-alias rejection |
| Redirects | `302` redirect, `404` for unknown codes, `410` for disabled or expired, negative and "gone" caching |
| Accounts | Email/password registration and login, Google OAuth, GitHub OAuth, development sign-in (non-production only) |
| Account security | Email verification, resend verification, forgot/reset password, session revocation on reset |
| Link management | Owner-scoped list, search, status filter, pagination, details, retarget, set/clear expiry, disable |
| Analytics | Click count, last click, 30-day daily series, breakdown by referrer/device/country, platform totals and top links |
| Presentation | Landing page, QR codes, dashboard chart and tables, responsive layout, accessible focus states |
| Operations | Liveness/readiness probes, Prometheus metrics, structured logs with redaction, graceful shutdown, migrations, backup and load-test scripts |
| Delivery | Docker Compose with two API replicas, worker, frontend, edge proxy, optional Cloudflare Tunnel, GitHub Actions CI |

## Technology stack

| Layer | Choice | Why |
| --- | --- | --- |
| API | Node.js 24, Fastify 5 (ESM) | Low overhead, schema-based validation, plugin lifecycle |
| Worker | Node.js, ioredis, pg | Same language and models; separate process isolates background load |
| Database | PostgreSQL 16 | Transactions, `FOR UPDATE SKIP LOCKED` outbox, partial indexes, `pg_trgm` search |
| Cache / queue | Redis 7 | Shared L2 cache, rate limiting, Streams, Pub/Sub invalidation |
| Frontend | React 18, Vite 6, React Router 7 | Fast SPA build, simple deployment as static files |
| Edge | Nginx + Cloudflare Tunnel | SPA/API routing, keepalive upstreams, TLS at Cloudflare, no open host ports |
| Observability | pino, prom-client | Structured logs and Prometheus exposition |
| Tests | Jest 29 (ESM), Fastify `inject` | Fast, hermetic unit and integration coverage |
| CI | GitHub Actions | Backend tests, frontend build, Compose validation |

## Service level objectives

These are the targets encoded in the load-test script and used during
validation:

| Objective | Target | Measured locally (50 concurrent) |
| --- | --- | --- |
| Warm redirect p95 | < 50 ms | 31.3 ms |
| Warm redirect p99 | < 100 ms | 39.0 ms |
| Redirect error rate | 0 | 0 across 25,186 requests |
| Readiness | DB required, Redis optional | `/health/ready` returns `200` with Redis absent |
| Recovery | Redis failure falls back to DB; DB failure returns `503` + `Retry-After` | Covered by unit/integration behaviour |

## Verified state

- 10 backend suites, 91 tests, all passing.
- 46 end-to-end smoke checks against the Nginx edge, all passing.
- Three load scenarios (warm, Zipf-like, invalid codes) at 2,393 – 2,518 req/s.
- All eight Compose services healthy after a clean rebuild.
- Live Google/GitHub OAuth credentials were not available in the development
  environment; the flow is covered by state-handling tests and account-linking
  unit tests, but a real provider round trip must be validated after
  registering OAuth apps. See [07 — Testing](07-testing.md) and
  [06 — Deployment](06-deployment-operations.md).
