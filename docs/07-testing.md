# 07 — Testing

## Strategy

The test strategy follows the risk profile of the system:

1. **Unit tests** cover the logic that is easy to get subtly wrong: URL and alias
   validation, LRU bounds, single-flight, token hashing/verification, queue
   semantics and percentile maths.
2. **Integration tests** boot the real Fastify server in-process with an
   in-memory PostgreSQL/Redis double and drive it through `app.inject()`. They
   exercise routing, hooks, auth, ownership scoping, cache population and error
   shapes without requiring Docker.
3. **Worker tests** call the handlers directly with the mock pool to verify
   aggregation, cleanup and retry/error propagation.
4. **Smoke tests** run against the real Nginx edge, PostgreSQL and Redis to prove
   the assembled stack works.
5. **Load tests** measure the redirect hot path under concurrency and enforce
   p95/p99 SLOs.
6. **Manual browser verification** covers the React flows that are not covered
   by an automated browser suite.

The suites are deterministic and hermetic: no external network calls, no shared
database, and L1 caches are cleared between tests. The one exception is the
smoke and load suites, which are explicitly end-to-end.

## Test inventory — 10 suites / 91 tests

### Unit — 48 tests

| Suite | Tests | Focus |
| --- | --- | --- |
| `tests/unit/validation.test.js` | 18 | Code format, alias safety/reserved words, URL schemes and length, active/expiry predicate, device classification, referrer host extraction |
| `tests/unit/lru-cache.test.js` | 8 | Positive/negative/gone caches, eviction, clearing, stats and isolation |
| `tests/unit/queue-service.test.js` | 7 | `XADD` publish, failure resilience, non-blocking click enqueue, consumer-group creation/BUSYGROUP, ack arguments |
| `tests/unit/cache-service.test.js` | 5 | Single-flight coalescing, cleanup on error, reuse after completion, L1 hit/miss integration |
| `tests/unit/code-generator.test.js` | 4 | Length, alphabet, randomness, retry export |
| `tests/unit/oauth-linking.test.js` | 4 | Reject unverified provider email, link verified identity, upgrade an existing unverified account, create a new verified user |
| `tests/unit/load-test.test.js` | 2 | Percentile accuracy and empty input |

### Integration — 43 tests

| Suite | Tests | Focus |
| --- | --- | --- |
| `tests/integration/routes.test.js` | 23 | Health, shortening, redirects (L1/L2/DB/404/410), cache invalidation, lifecycle, aliases, management auth, 503 + `Retry-After`, request IDs, public/protected stats |
| `tests/integration/auth.test.js` | 15 | Providers, registration and HttpOnly cookie, email normalisation and duplicates, weak/wrong credentials, login/logout, ownership isolation, anonymous links, operator scope, expiry set/clear, cross-origin rejection, dev login, verification gating, management auth, unconfigured OAuth, signed state validation |
| `tests/integration/worker.test.js` | 5 | Click aggregation and error propagation, expiry cleanup (with and without work), lifecycle handler |

Counts are verified from the current test files. Run `npm test` in `backend/`
for the authoritative result.

## How the integration harness works

```js
const app = await buildServer({
  logger: false,
  pg: createMockPgPool(),
  redis: createMockRedis(),
  skipRateLimit: true,      // route logic without limiter noise
  skipUnderPressure: true,  // auth suite
});
await app.ready();
const res = await app.inject({ method: 'POST', url: '/api/shorten', payload: {...} });
```

- `tests/fixtures/mock-db.js` implements the subset of SQL the application uses:
  URLs, users, sessions, auth tokens, OAuth accounts, outbox, click analytics
  and breakdown. Duplicate inserts throw PostgreSQL error code `23505`, so the
  real conflict paths are exercised.
- The mock Redis supports `mget`, pipelines, `setex`, `del`, `xadd`, `xreadgroup`,
  `xack`, `xautoclaim`, `publish` and `subscribe`-style discovery.
- `l1Clear()` between tests prevents cross-test cache leakage.
- OAuth is tested at the state layer: missing cookie, mismatched state, expired
  state and the happy path up to token exchange. A live provider round trip is
  not part of CI.

## Smoke suite — 46 assertions

`scripts/smoke.sh` runs against `EDGE_URL` (default `http://localhost:8080`) and
fails on the first mismatch. It prints PASS/FAIL per assertion and exits
non-zero if any fail.

| Group | Representative assertions |
| --- | --- |
| Frontend & probes | Landing page `200` with `<div id="root">`, live `200`, ready `200` |
| Public shortening | Create `201`, redirect `302` with the right `Location`, custom alias `201`, duplicate alias `409`, reserved alias `400`, unknown code `404` |
| Management | `/api/links` `401` without credentials, `200` with key, stats `200`, retarget `200`, redirect reflects update, disable `204`, disabled link `410` |
| Auth | Providers `200`, `/me` `401`, register `201`, `/me` `200`, duplicate email `409`, logout `204`, `/me` `401` after logout, wrong password `401`, login `200`, forgot-password `202` for known and unknown emails |
| Ownership | Signed-in shorten returns `owned: true`, anonymous returns `false`, history contains the owned link, second account gets `404` on read and retarget, owner sets/clears expiry, owned link still redirects |
| Security | Cross-origin write `403`, metrics requires a token when configured |

The metrics assertion is conditional on `METRICS_TOKEN`; with a token configured
the run is 46/46.

## Manual end-to-end verification

Performed in a real browser against the running Compose stack:

| Flow | Result |
| --- | --- |
| Landing page anonymous shorten | Passed |
| Custom alias, copy link, open redirect | Passed |
| Register with email/password, land on dashboard | Passed |
| Create owned link, see it in history, open details | Passed |
| Second account cannot read or retarget the first account's link | Passed |
| Set expiry, clear expiry, verify details and redirect | Passed |
| Disable link, confirm `410` | Passed |
| Sign out from dashboard lands on `/` (not `/login`) | Passed |
| Login again, `/me` restored | Passed |
| Email verification link is single-use | Passed (with SMTP configured) |
| Password reset revokes existing sessions | Passed |
| OAuth buttons with real Google/GitHub apps | **Not verified** — no live credentials in the dev environment; state handling is covered by tests |

## Load test — results

Tool: `scripts/load-test.js`, 50 concurrent workers, 10 seconds per scenario,
two API replicas behind Nginx, PostgreSQL and Redis running locally. Raw output
is stored in `validation/load-test-ulwp5y.json`.

| Scenario | Requests | RPS | Errors | p95 | p99 | SLO |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| Warm cache (L1/L2 hits) | 25,186 | 2,517.6 | 0 | 31.3 ms | 39.0 ms | Pass |
| Zipf-like (80% hot / 20% tail) | 24,692 | 2,468.2 | 0 | 32.5 ms | 43.7 ms | Pass |
| Invalid codes (negative cache) | 23,944 | 2,393.4 | 0 | 34.6 ms | 50.1 ms | Pass |

Interpretation:

- The redirect path is cache-dominated; the invalid-code scenario stays fast
  because negative caching prevents database lookups.
- Latency includes the client, local Docker networking and Nginx. Application
  time is lower.
- These are **local** numbers on the development machine, not a free-tier VM
  benchmark. Re-run on the target host before making capacity promises.

Run it yourself:

```bash
TARGET_URL=http://localhost:8080 \
CONCURRENCY=100 DURATION_SECONDS=20 \
node scripts/load-test.js
```

The script creates hot and cold links, warms caches, runs the three scenarios,
evaluates `p95 < 50 ms` and `p99 < 100 ms`, and writes a timestamped JSON file
to `validation/`.

## Continuous integration

`.github/workflows/ci.yml` runs on every push to `main` and every pull request:

| Job | Steps |
| --- | --- |
| **Backend tests** | Node 24, `npm ci`, `npm test` (10 suites / 91 tests with coverage) |
| **Frontend build** | Node 24, `npm ci`, `npm run build` |
| **Compose config** | Copy `.env.production.example`, substitute CI-safe secrets, `docker compose config --quiet` |

CI does not run the smoke or load suites because they need the full stack.
Those are run by `scripts/deploy.sh` and manually before releases.

## Commands

```bash
# Backend (from backend/)
npm ci
npm test                # all suites with coverage
npm run test:unit
npm run test:integration

# Frontend (from frontend/)
npm ci
npm run build

# End-to-end (stack must be running)
EDGE_URL=http://localhost:8080 ./scripts/smoke.sh

# Load
TARGET_URL=http://localhost:8080 CONCURRENCY=50 DURATION_SECONDS=10 \
  node scripts/load-test.js
```

Use `npm test`, not `npx jest`: the suites are ESM and require
`--experimental-vm-modules`, which the package script supplies.

## Known testing gaps

- No committed browser automation (Playwright/Cypress); UI flows were verified
  manually.
- No live OAuth provider test in CI.
- No chaos/fault-injection tests; Redis and PostgreSQL failure behaviour is
  covered by unit-level doubles and code inspection, not by killing containers
  in an automated test.
- No dedicated tests for the Nginx routing table beyond what the smoke suite
  exercises.
- Analytics delivery is at-least-once; duplicate counting under retry is a known
  trade-off and is not asserted against.
- Load results are from one machine and one topology.
