# Shortly — Load & Stress Test Report

**Date:** 2026-10-31
**Target:** `http://localhost:8080` (nginx edge, local Docker Compose stack)
**Tool:** k6 v2.3.0 (`C:\Program Files\k6\k6.exe`)
**Script:** [`load-test.js`](load-test.js) · **Runner:** [`run-all.ps1`](run-all.ps1)

---

## 1. Executive summary

| Question | Answer |
|---|---|
| Does the stack handle the full k6 suite? | Yes — smoke, load, and stress all exit 0 |
| Failed requests (final run) | **0** of 1,956,400 |
| Checks passed (final run) | **100%** (3,880,864 checks) |
| Rate-limit rejections (429) | **0%** |
| Load-profile SLO thresholds | **23/23 PASS** |
| Sustained throughput observed | **3,514 req/s** (load, 68 VUs) and **5,075 req/s** avg (stress ramp to 800 VUs) |
| Redirect latency | hot p95 **25.8 ms** / p99 **42.7 ms** under load |
| Critical defect found | **Redis stream was unbounded** and consumed the entire 256 MB instance, evicting the whole cache/rate-limit keyspace |
| Defect status | **Fixed and verified** — stream capped at ~100k entries, **0 evictions**, cache and limiter functional |

The test run also exposed a deployment issue: nginx cached a stale app-container IP after a rebuild, leaving one API replica unreachable. Restarting nginx restored both replicas; the final run has zero failures.

---

## 2. Environment under test

| Component | Details |
|---|---|
| Host | Windows 11 (10.0.26300), Intel i5-12450HX (8C/12T), 11.7 GB RAM |
| Container runtime | Docker Desktop 29.5.2 (WSL2 backend), Docker Compose |
| Edge | nginx 1.31.8 (`127.0.0.1:8080` → nginx:80) |
| API | 2 × Fastify 5 on Node.js 24.22.2 (`app1`, `app2`) |
| Frontend | React/Vite static build served by nginx |
| Database | PostgreSQL 16.15 |
| Cache / queue | Redis 7.4.9, `maxmemory 256mb`, `volatile-lru`, AOF `everysec` |
| Background worker | Node.js consumer (streams, outbox relay, cleanup) |
| Load generator | k6 v2.3.0, running on the same host |

Relevant limits: shorten 20/min, redirect 1200/min, manage 240/min, auth 20/5 min — all per client IP.

---

## 3. Test design

### 3.1 Profiles

| Profile | Duration | Virtual users / pattern | Purpose |
|---|---|---|---|
| `smoke` | 1 iteration | 1 VU | Sanity: stack reachable, checks green |
| `load` | 2 min | 68 constant VUs across 8 scenarios | Expected-load latency vs SLOs |
| `stress` | 5 min | ramp 1 → 50 → 100 → 200 → 400 → 800 VUs + 1 health VU | Capacity limit / degradation behavior |

Load-profile scenario mix (68 VUs total):

| Scenario | VUs | Traffic |
|---|---|---|
| `redirect_hot` | 25 | Cached short codes (`302`) |
| `redirect_mixed` | 25 | Mix of cached and uncached codes |
| `redirect_miss` | 6 | Unknown codes (`404`) |
| `shorten` | 3 | Authenticated link creation |
| `manage` | 3 | List / detail / stats |
| `auth_flow` | 2 | Register-free login, me, logout |
| `frontend` | 3 | Landing page + static assets |
| `health` | 1 | `/health/live`, `/health/ready`, `/health` |

### 3.2 Fixtures and methodology

- Setup creates 10 "hot" links (each warmed 5×) and 40 "cold" links, plus one test account.
- Redirects are requested with `redirects: 0` so the measured latency is the redirect response itself, not the downstream page.
- `X-Forwarded-For` is rotated per request. This intentionally prevents per-IP rate limits from throttling the capacity test; the 429 counter is still tracked. It does **not** validate that limits trip — that is covered separately by the limiter's config and unit behavior.
- Custom Trends (`k6_*_ms`) isolate endpoint latency from connection/setup noise.
- Thresholds abort/fail the load profile if an SLO regresses.

### 3.3 SLO thresholds (load profile)

| Metric | Threshold |
|---|---|
| `checks` | rate > 0.99 |
| `http_req_failed` | rate < 0.01 |
| `rate_limit_hits` | rate < 0.001 |
| redirect hot | p95 < 50 ms, p99 < 100 ms |
| redirect mixed | p95 < 75 ms, p99 < 150 ms |
| redirect miss | p95 < 75 ms, p99 < 150 ms |
| shorten | p95 < 300 ms, p99 < 600 ms |
| manage list | p95 < 250 ms, p99 < 500 ms |
| manage stats | p95 < 300 ms, p99 < 600 ms |
| auth login | p95 < 1000 ms, p99 < 2000 ms |
| frontend index | p95 < 100 ms, p99 < 250 ms |
| health live | p95 < 20 ms, p99 < 50 ms |
| health ready | p95 < 50 ms, p99 < 100 ms |

The stress profile defines no thresholds (it is a capacity observation run and must not abort early).

---

## 4. Final results (both replicas healthy)

### 4.1 Smoke

| Metric | Value |
|---|---|
| Requests | 116 |
| Failed | 0.00% |
| Checks | 100% (12/12) |
| 429 responses | 0 |
| `health/live` | 2.09 ms |
| `health/ready` | 3.23 ms |

Thresholds: **PASS** (`checks`, `http_req_failed`).

### 4.2 Load (2 min, 68 VUs)

**426,803 requests · 3,513.74 req/s · 0 failed · 100% checks · 0 × 429**

| Endpoint | avg | p50 | p95 | p99 | max |
|---|---:|---:|---:|---:|---:|
| redirect_hot | 15.01 | 13.76 | **25.81** | **42.72** | 246.24 |
| redirect_mixed | 14.98 | 13.74 | 25.84 | 42.44 | 205.45 |
| redirect_miss | 27.38 | 25.43 | 45.02 | 65.43 | 224.57 |
| shorten | 43.06 | 40.57 | 68.41 | 95.91 | 146.92 |
| manage_list | 29.30 | 27.37 | 47.37 | 73.39 | 99.74 |
| manage_detail | 29.43 | 27.48 | 48.84 | 72.68 | 142.18 |
| manage_stats | 28.15 | 25.28 | 48.64 | 78.96 | 260.62 |
| auth_login | 126.91 | 121.48 | 179.60 | 202.89 | 205.95 |
| auth_me | 16.72 | 15.70 | 30.13 | 51.07 | 74.45 |
| auth_logout | 18.83 | 17.33 | 33.43 | 56.42 | 83.31 |
| frontend_index | 5.03 | 3.25 | 13.55 | 30.96 | 40.70 |
| frontend_asset | 8.17 | 6.17 | 20.07 | 43.01 | 59.61 |
| health_live | 9.17 | 7.76 | 20.00 | 34.97 | 47.25 |
| health_ready | 19.88 | 18.30 | 35.31 | 55.91 | 57.41 |

*All values in milliseconds. All 23 thresholds PASS.*

Note: `health_live` p95 is 19.9994 ms against a 20 ms threshold — a pass, but with no margin. Under CPU contention the health probe inherits scheduler delay even though the handler itself is trivial; consider relaxing that threshold or tagging health checks to a separate scenario if it proves flaky.

### 4.3 Stress (5 min, ramp to 800 VUs)

**1,529,481 requests · 5,074.68 req/s average over the ramp · 0 failed · 100% checks · 0 × 429**

| Endpoint | avg | p50 | p95 | p99 | max |
|---|---:|---:|---:|---:|---:|
| redirect_mixed | 52.29 | 39.65 | 102.11 | 141.01 | 4,879.61 |
| health_live | 42.63 | 17.01 | 71.65 | 865.40 | 1,715.33 |
| health_ready | 82.05 | 39.84 | 146.94 | 783.97 | 4,081.65 |

Observations:

- Throughput scales from 3.5k req/s (68 VUs) to a 5.1k req/s average during a ramp that spends most of its time below 800 VUs. The run does not represent a fixed-rate peak; treat it as a curve.
- No 5xx responses and no client-visible failures at any stage. The multi-second maxima are host/VM scheduling stalls (single Docker Desktop VM), not application errors.
- Redis and PostgreSQL stayed responsive throughout; the worker drained the event stream to `pending 0` / `lag 0` after the run.

---

## 5. Defect found: unbounded Redis stream

### 5.1 Symptom

After the first stress run, Redis was at its memory ceiling and the cache/rate limiter had effectively stopped existing:

| Metric | Before fix |
|---|---|
| `XLEN url_shortener:events` | **1,032,352** |
| Stream memory | **~275 MiB** (288,712,384 B) |
| `DBSIZE` | **1** (only the stream) |
| `evicted_keys` | **534,073** |
| `expired_keys` | 517,051 |
| `used_memory` / `maxmemory` | **255.68 / 256 MB** |

### 5.2 Root cause

- Every click and lifecycle event is appended to a Redis Stream.
- `XACK` marks an event consumed but **does not remove it**; no `XTRIM`/`MAXLEN` was ever applied.
- Streams have no TTL and are **not evictable** under `volatile-lru`.
- Once the stream filled `maxmemory`, Redis evicted the only evictable keys — all cache entries and rate-limit counters. Redirects kept working mostly from the in-process L1 cache, which is why the failure was silent, but the L2 cache and distributed rate limiter were gone.

### 5.3 Fix

All producers now bound the stream on write (`XADD ... MAXLEN ~ <limit>`), and new settings are wired through Compose and documented:

| File | Change |
|---|---|
| `backend/src/config.js` | `QUEUE_STREAM_MAX_LEN` (default `100000`), `QUEUE_DEAD_LETTER_MAX_LEN` (default `10000`) |
| `backend/src/services/queue-service.js` | `MAXLEN ~` on `publishEvent`, both click-batch write paths, and dead-letter writes |
| `backend/src/workers/worker.js` | `MAXLEN ~` on outbox-relay publishes |
| `docker-compose.yml` | Passes both env vars to API and worker |
| `.env.example`, `.env.production.example` | Documented defaults and the memory relationship |
| `docs/06-deployment-operations.md` | Documented the settings and failure mode |

The existing backlog was trimmed once (`XTRIM ... MAXLEN 100000`), freeing ~230 MB before the rebuild.

### 5.4 Verification (after fix)

| Metric | Before | After (final run) |
|---|---|---|
| Stream entries | 1,032,352 | **100,012** |
| Stream memory | ~275 MiB | **26.8 MiB** |
| `DBSIZE` | 1 | **10,805** (post-run, after TTL expiry) |
| `evicted_keys` | 534,073 | **0** |
| `expired_keys` | 517,051 | 3,713,084 (normal rate-limit TTL churn) |
| `used_memory` / `maxmemory` | 255.68 / 256 MB | **28.32 / 256 MB** |
| Consumer `pending` / `lag` | 0 / 0 | **0 / 0** |
| Dead-letter entries | 0 | 0 |
| Worker errors during run | — | none |

Mid-run sampling also showed the cache and limiter working normally (278k live keys during the ramp in the intermediate run, zero evictions), which was impossible before the fix.

### 5.5 Trade-off

`MAXLEN ~` trims the oldest entries regardless of delivery. With the default 100k cap (~28 MB) a worker that falls far behind under sustained extreme throughput can lose the oldest click events. Click analytics are explicitly best-effort in this codebase; lifecycle events are currently log-only. Raise `QUEUE_STREAM_MAX_LEN` only together with `REDIS_MAXMEMORY`, or scale consumers. Do not size the cap so large that the stream can consume the instance again.

---

## 6. Operational finding: stale nginx upstream after container recreation

During the post-fix rebuild, `app1`/`app2` were recreated and received new container IPs, but nginx (not recreated) kept the IP resolved at startup. One upstream address belonged to the worker container, which refuses HTTP on port 3000. Nginx retried the healthy replica, so most requests succeeded, but:

- The edge effectively served **one API replica** (throughput dropped from ~4.3k to ~3.3k req/s).
- The intermediate run recorded **4 failed requests / 4 failed checks** out of 1.3M, and error logs showed `connect() failed ... 172.21.0.3:3000` every ~30 s.

Restarting nginx refreshed the upstream addresses. Verification: 40 test requests split **+20 / +20** across `app1` and `app2`, `connect() failed` errors stopped, and the final run has **0 failures**.

**Recommendation for the runbook:** restart nginx whenever API containers are recreated, or configure dynamic upstream resolution (`resolver 127.0.0.11 valid=10s;` plus `resolve` on the upstream servers, nginx 1.27+). This is an operational nginx behavior, not an application defect.

---

## 7. Before / after comparison

| Run | Profile | Requests | Req/s | Redirect p95 | Redirect p99 | Failed |
|---|---|---:|---:|---:|---:|---:|
| Before fix | load | 523,490 | 4,307 | 20.45 | 33.04 | 0 |
| Before fix | stress | 1,765,825 | 5,867 | 91.09 | 129.38 | 0 |
| After fix, one replica | load | 403,384 | 3,320 | 27.20 | 41.12 | 0 |
| After fix, one replica | stress | 1,317,610 | 4,378 | 111.10 | 145.01 | 4 (0.0003%) |
| **After fix, both replicas (final)** | **load** | **426,803** | **3,514** | **25.81** | **42.72** | **0** |
| **After fix, both replicas (final)** | **stress** | **1,529,481** | **5,075** | **102.11** | **141.01** | **0** |

The pre-fix throughput is **not a valid performance baseline**: with the keyspace evicted, Redis skipped meaningful cache and rate-limit work. The final run exercises the system as designed and remains comfortably inside all SLOs. Differences of this size on a single Docker Desktop host are also sensitive to VM scheduling and accumulated test data.

---

## 8. Caveats and limitations

1. **Single-host test.** k6, nginx, both API replicas, PostgreSQL, and Redis share one 12-thread desktop with 11.7 GB RAM. Results indicate behavior, not production capacity.
2. **Stress is a ramp, not a plateau.** The 5.1k req/s figure is the average over a 5-minute ramp to 800 VUs. Do not quote it as a fixed peak.
3. **Per-IP rate limiting is deliberately bypassed** by rotating `X-Forwarded-For`; 0 × 429 validates that normal traffic is not rejected, not that limits trigger. Load-profile thresholds still fail on any unexpected 429s.
4. **Long-tail latency.** Stress maxima of 4–5 s (and health p99 in the hundreds of ms) are consistent with a single-VM scheduling stall. No 5xx were logged and all requests eventually succeeded.
5. **Analytics completeness.** Under stress the producer can outpace the single worker; with `MAXLEN ~` the oldest unacked click events can be trimmed. This does not affect redirects, auth, or link management.
6. **Test data remains** in PostgreSQL (k6 users, sessions, links, clicks). It is isolated under `k6*` aliases / `k6-*.example.test` users but was not cleaned up.
7. **Docker Desktop crashed once** (engine segfault) during the first rebuild. It was restarted, containers recovered from named volumes, and the build/test was repeated. This is unrelated to application behavior but is part of the run history.

---

## 9. How to reproduce

Single profile:

```powershell
& "C:\Program Files\k6\k6.exe" run `
  -e BASE_URL=http://localhost:8080 `
  -e PROFILE=smoke `
  "D:\College\Projects\URL SHORTNER NEW\load-tests\load-test.js"
```

Full suite (smoke → load → stress; reads `ADMIN_API_KEY` and `METRICS_TOKEN` from `.env` without printing them):

```powershell
powershell -ExecutionPolicy Bypass -File `
  "D:\College\Projects\URL SHORTNER NEW\load-tests\run-all.ps1"
```

Profiles accept overrides via `-e` (e.g. `PROFILE=load VUS=50 DURATION=5m`, `PROFILE=soak DURATION=30m`).

---

## 10. Artifacts

| Artifact | Location |
|---|---|
| Final smoke results | [`results/01-smoke.json`](results/01-smoke.json) |
| Final load results | [`results/02-load.json`](results/02-load.json) |
| Final stress results | [`results/03-stress.json`](results/03-stress.json) |
| Pre-fix baseline | [`results/before-fix/`](results/before-fix/) |
| Post-fix, one replica (stale nginx) | [`results/after-fix-one-replica/`](results/after-fix-one-replica/) |
| k6 suite | [`load-test.js`](load-test.js) |
| Suite runner | [`run-all.ps1`](run-all.ps1) |
