# 06 — Deployment & Operations

## Target topology

```mermaid
flowchart TB
    U[Users] -->|HTTPS 443| CF[Cloudflare<br/>DNS, TLS, WAF, DDoS]
    CF -->|Tunnel| Tunnel[cloudflared container<br/>optional profile]
    Tunnel -->|http://nginx:80| N[Nginx edge]
    N --> FE[frontend:80<br/>static SPA]
    N --> A1[app1:3000]
    N --> A2[app2:3000]
    A1 --> P[(postgres:16)]
    A2 --> P
    A1 --> R[(redis:7)]
    A2 --> R
    W[worker] --> P
    W --> R
    M[migrate<br/>one-shot] --> P
```

Minimum viable host: one Linux VM with Docker Engine and Compose v2 (2 vCPU /
4 GB RAM is comfortable for the default pools). Nginx binds only to
`127.0.0.1:${EDGE_PORT:-8080}`; with a Cloudflare Tunnel there is **no inbound
port** to expose or firewall.

## Prerequisites

- Docker Engine 24+ with Compose v2.
- A public domain on Cloudflare (for TLS/WAF/tunnel).
- `openssl` to generate secrets.
- Optional: Google and/or GitHub OAuth apps; SMTP credentials for verification
  and reset emails.

## 1. Configure the environment

```bash
cp .env.production.example .env
```

Replace every required value. Generate secrets with:

```bash
openssl rand -hex 32   # ADMIN_API_KEY
openssl rand -hex 32   # SESSION_SECRET
openssl rand -hex 24   # PGPASSWORD
openssl rand -hex 24   # REDIS_PASSWORD
```

### Required in production

| Variable | Requirement |
| --- | --- |
| `BASE_URL` | Public HTTPS origin, e.g. `https://links.example.com` |
| `APP_URL` | Browser origin; normally equal to `BASE_URL` |
| `ADMIN_API_KEY` | ≥ 24 chars, not a placeholder (use 32+ random) |
| `SESSION_SECRET` | ≥ 32 random chars, not the dev default |
| `PGPASSWORD` | ≥ 12 chars, not `changeme` |
| `REDIS_PASSWORD` | ≥ 12 chars when set (strongly recommended) |
| `AUTH_DEV_LOGIN` | Must be `false` |
| `SMTP_HOST` | Required only when `AUTH_REQUIRE_EMAIL_VERIFICATION=true` |

The API validates these at startup and **refuses to boot** with an insecure
configuration. This is intentional: a silently insecure deploy is worse than a
failed one.

### Optional / tuning

| Variable | Default | Effect |
| --- | --- | --- |
| `CORS_ORIGINS` | empty | Extra comma-separated browser origins |
| `SESSION_TTL_DAYS` | `30` | Session lifetime |
| `AUTH_REQUIRE_EMAIL_VERIFICATION` | `false` | Block login until email verified |
| `PASSWORD_MIN_LENGTH` | `10` | Password policy |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | empty | Enable Google sign-in |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | empty | Enable GitHub sign-in |
| `OAUTH_CALLBACK_BASE` | `BASE_URL` | Origin used in OAuth redirect URIs |
| `SMTP_*`, `MAIL_FROM` | localhost defaults | Verification/reset delivery |
| `PG_POOL_MIN` / `PG_POOL_MAX` | `2` / `20` | Per-API-instance pool |
| `PG_SHARED_BUFFERS` / `PG_EFFECTIVE_CACHE_SIZE` | `256MB` / `768MB` | PostgreSQL tuning |
| `REDIS_MAXMEMORY` | `256mb` | Cache ceiling; Streams are not evicted under `volatile-lru` |
| `L1_MAX_ENTRIES` / `L1_DEFAULT_TTL_MS` | `20000` / `60000` | Per-instance cache |
| `L2_DEFAULT_TTL_SECONDS` | `3600` | Shared cache TTL |
| `RATE_LIMIT_*` | see API doc | Per-IP limits |
| `QUEUE_BATCH_SIZE` / `QUEUE_MAX_RETRIES` | `100` / `3` | Stream consumption and dead-letter threshold |
| `QUEUE_STREAM_MAX_LEN` / `QUEUE_DEAD_LETTER_MAX_LEN` | `100000` / `10000` | MAXLEN cap applied on every XADD. Required: streams have no TTL and are not evictable under `volatile-lru`, so an unbounded stream eventually fills maxmemory and evicts the cache/rate-limit keyspace |
| `CLICK_BUFFER_MAX_BATCH` | `250` | Click buffer batch size |
| `LOG_LEVEL` | `info` | pino level |
| `METRICS_TOKEN` | empty | Required to scrape `/metrics` unless `METRICS_PUBLIC=true` |
| `EDGE_PORT` | `8080` | Loopback port for the edge |
| `TUNNEL_TOKEN` | empty | Cloudflare Tunnel credential |

Never commit `.env`. It is gitignored; only `.env.example` and
`.env.production.example` belong in the repository.

## 2. Start the stack

```bash
./scripts/deploy.sh            # build + start + wait + smoke
./scripts/deploy.sh --tunnel   # also start cloudflared
./scripts/deploy.sh --pull     # refresh base images first
```

Or manually:

```bash
docker compose up -d --build
docker compose --profile tunnel up -d   # only when using a tunnel
```

Startup order is enforced by health checks:

1. `postgres` becomes healthy (`pg_isready`).
2. `redis` becomes healthy (`PING`).
3. `migrate` runs to completion and exits.
4. `app1`, `app2` and `worker` start (they require the migrate job to complete).
5. `nginx` starts after both APIs report healthy.

If a step fails, the dependent services do not start. `docker compose ps` shows
the state; `docker compose logs <service>` shows why.

### Services

| Service | Image / build | Port | Health check |
| --- | --- | --- | --- |
| `postgres` | `postgres:16-alpine` | internal 5432 | `pg_isready`, 5 s interval, 12 retries |
| `redis` | `redis:7-alpine` | internal 6379 | `redis-cli ping`, 5 s interval |
| `migrate` | backend image | — | Exits `0`; `app*` require completion |
| `app1`, `app2` | backend image | internal 3000 | `/health/ready` via Node `fetch` |
| `worker` | backend image, `worker.js` | internal 3001 | `/health/live`, 15 s interval |
| `frontend` | frontend image (Nginx) | internal 80 | `wget /` |
| `nginx` | `nginx:alpine` | `127.0.0.1:8080` | `/health/live` via edge |
| `cloudflared` | `cloudflare/cloudflared` | — | Tunnel profile only |

PostgreSQL is tuned in the Compose command: `max_connections=200`,
`shared_buffers=256MB`, `effective_cache_size=768MB`, `work_mem=8MB`,
`maintenance_work_mem=64MB`, `random_page_cost=1.1`,
`checkpoint_completion_target=0.9`, `wal_buffers=16MB`, and logging of
statements slower than 500 ms.

Redis runs with AOF (`appendonly yes`, `appendfsync everysec`), a 256 MB
`volatile-lru` ceiling, RDB snapshots every 900 s if at least one key changed,
and a 60 s TCP keepalive. Streams and other non-expiring keys are not evicted by
`volatile-lru`; monitor memory if event volume is high.

## 3. Put Cloudflare in front

### Option A — Cloudflare Tunnel (recommended, no inbound ports)

1. In the Cloudflare dashboard, create a tunnel and add a public hostname.
2. Point the hostname's service at `http://nginx:80`.
3. Copy the tunnel token into `.env` as `TUNNEL_TOKEN`.
4. `docker compose --profile tunnel up -d`.
5. Set `BASE_URL`/`APP_URL` to the public hostname and redeploy the APIs so the
   origin and OAuth callback URLs match.

### Option B — Cloudflare proxy to the host

1. Run the stack without the tunnel.
2. Expose `127.0.0.1:8080` through your firewall/reverse proxy on 80/443, or
   change the Compose port mapping deliberately.
3. Enable the Cloudflare proxy (orange cloud) and “Full (strict)” TLS.
4. Restrict direct origin access to Cloudflare IP ranges if the VM has a public
   IP.

TLS terminates at Cloudflare; Nginx speaks plain HTTP inside the private Docker
network. `X-Forwarded-Proto` is preserved by the edge config, and Fastify trusts
proxies (`TRUST_PROXY=true`) so client IPs and secure-cookie decisions are
correct.

### DNS and OAuth

- `BASE_URL=https://links.example.com` → the short domain. Short links are
  `${BASE_URL}/${code}`.
- OAuth redirect URIs (register exactly):
  - `https://links.example.com/api/auth/oauth/google/callback`
  - `https://links.example.com/api/auth/oauth/github/callback`
- If the SPA is served from a different origin, set `APP_URL` and
  `CORS_ORIGINS` accordingly, and make sure the session cookie is acceptable
  cross-site. The simplest and recommended layout is one origin for app + API,
  as Nginx already provides.

## 4. Verify the deployment

```bash
docker compose ps
curl -fsS http://127.0.0.1:8080/health/ready | jq
EDGE_URL=http://127.0.0.1:8080 ./scripts/smoke.sh
```

`deploy.sh` already waits up to 120 s for readiness and runs the smoke suite.
The smoke suite covers landing, probes, shortening, aliases, redirects,
management, auth flows, ownership isolation, expiry, CORS and metrics.

## Operations runbook

### Logs

```bash
docker compose logs -f app1 app2 worker
docker compose logs -f nginx
```

pino redacts `authorization`, `x-api-key`, `cookie` and `set-cookie`. Request
logs include method, URL, host, client IP and status; in production Fastify's
automatic request logging is disabled, so only application events and errors are
emitted.

### Metrics

```bash
curl -H "X-Metrics-Token: $METRICS_TOKEN" http://127.0.0.1:8080/metrics
```

| Metric | Meaning |
| --- | --- |
| `urlshortener_http_request_duration_seconds` | Latency histogram by method/route/status |
| `urlshortener_http_requests_total` | Request counter |
| `urlshortener_cache_events_total` | L1/L2 hits, misses, errors by layer |
| `urlshortener_click_events_total` | Queued, published, failed, dropped clicks |
| `urlshortener_rate_limit_hits_total` | Rejected requests |
| `urlshortener_db_errors_total` | DB errors by operation |
| `urlshortener_db_circuit_open` | `1` while the redirect breaker is open |
| `urlshortener_pg_pool_connections` | Pool total/idle/waiting |
| `urlshortener_l1_cache_entries` | Positive/negative/gone entries |

`/metrics` returns `404` unless `METRICS_TOKEN` is configured and supplied (or
`METRICS_PUBLIC=true`). Nginx also blocks requests without a credential header,
because behind a tunnel every request appears to come from a private IP.

### Backups

```bash
./scripts/backup-db.sh                       # backups/urlshortener-<ts>.sql.gz
RETENTION_DAYS=14 ./scripts/backup-db.sh     # custom retention
```

Restore:

```bash
gunzip -c backups/urlshortener-<ts>.sql.gz | \
  docker compose exec -T postgres psql -U "$PGUSER" -d "$PGDATABASE"
```

Schedule backups with cron/systemd timers and copy them off the VM. Redis is
disposable: losing it costs cache warmth, rate-limit counters and unprocessed
Stream events. PostgreSQL contains all authoritative data.

### Scaling

| Need | Action |
| --- | --- |
| More redirect throughput | Add `app3` replicas and list them in `nginx/nginx.conf` upstream |
| More analytics throughput | Run another `worker` with a unique `QUEUE_CONSUMER_NAME`; the consumer group distributes messages |
| More DB read capacity | Add a read replica for management/statistics; the redirect path is primary-key lookup |
| Hot-link traffic | Add Cloudflare cache rules or raise `L1_MAX_ENTRIES`/`L2_DEFAULT_TTL_SECONDS` |
| PostgreSQL pressure | Raise pool sizes carefully (`max_connections=200` total across 2 APIs + worker), or add PgBouncer |

The API is stateless, so replicas need no sticky sessions. Sessions live in
PostgreSQL and shared cache state lives in Redis.

### Common incidents

| Symptom | Check | Remedy |
| --- | --- | --- |
| `503` on redirects, `db_circuit_open=1` | `docker compose logs app1`, PostgreSQL health | Restore PostgreSQL; the breaker half-opens after 5 s |
| Redirects work but dashboards are stale | Redis health, invalidation logs | Restart Redis/apps; L1 TTL bounds staleness to 60 s |
| 401s after a password reset | Expected: all sessions revoked | Sign in again |
| Login redirects with `invalid_state` | Clock skew, `SESSION_SECRET` changed between start and callback, cookies blocked | Use one secret, allow the state cookie, retry within 10 minutes |
| No verification/reset emails | `SMTP_*`, mailer logs | Configure SMTP; tokens are never logged in production |
| OAuth button missing | `/api/auth/providers` | Set both client ID and secret, restart |
| Rate limits seem absent | Redis down; limiter fails open | Restore Redis |
| `permission denied to create extension "pg_trgm"` | Migration 002 | Grant extension rights or pre-create `pg_trgm` |
| Images fail to build on older Docker Desktop | BuildKit/Compose bake | `DOCKER_BUILDKIT=0 COMPOSE_BAKE=false docker compose build` |
| Worker unhealthy but analytics continue | `/health/live` stalled threshold (30 s) | Check blocking Redis connection, network, and worker logs |

### Graceful shutdown

- API: stops accepting connections, flushes the click buffer, closes Fastify,
  then exits; forced exit after 10 s. Compose allows 15 s.
- Worker: clears intervals, waits up to 8 s for an in-flight batch, closes
  Redis and PostgreSQL; Compose allows 20 s.
- In-flight HTTP requests are allowed to finish within the grace period.

### Upgrade procedure

```bash
git pull
./scripts/backup-db.sh
./scripts/deploy.sh --pull
docker compose ps
```

Migrations run before the new API containers. They are additive and
transactional; still take a backup first. Rolling back means checking out the
previous commit and redeploying — the schema is designed so earlier code
continues to work with added columns/tables.

## Limitations of this deployment

- **Single VM is a single point of failure.** Two API containers protect against
  process failure, not host failure. For higher availability, spread services
  across hosts and use a managed PostgreSQL/Redis.
- **No autoscaling.** Replica count is static in Compose.
- **Cloudflare configuration is external.** WAF rules, cache rules and tunnel
  setup are not in this repository.
- **No log aggregation or tracing.** Logs are per container; metrics are
  process-local counters exposed via Prometheus at the edge.
- **No automated PostgreSQL failover or PITR.** Backups are logical dumps.
