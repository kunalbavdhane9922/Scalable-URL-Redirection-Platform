# Project Information — Scalable URL Redirection Platform

This folder is the single source of truth for how the platform is built, how it
behaves under load, how it is deployed, and how it is verified. Every statement
here is derived from the code in this repository, not from a separate design
that the implementation may have drifted away from.

## Document map

| Document | What it answers |
| --- | --- |
| [01 — Overview](01-overview.md) | What the product is, who uses it, what is in scope, and the technology stack |
| [02 — Architecture](02-architecture.md) | Components, request flows, caching, event pipeline, scaling and failure behaviour |
| [03 — Data Model](03-data-model.md) | Tables, relationships, indexes, lifecycle and retention |
| [04 — Authentication & Authorization](04-authentication-authorization.md) | Password and OAuth sign-in, sessions, verification, reset, ownership scope |
| [05 — API Reference](05-api-reference.md) | Every HTTP endpoint, payloads, status codes and rate limits |
| [06 — Deployment & Operations](06-deployment-operations.md) | Docker Compose topology, environment, Cloudflare tunnel, runbook |
| [07 — Testing](07-testing.md) | Test pyramid, all 10 suites, smoke checks, E2E matrix, load results, CI |
| [08 — Security](08-security.md) | Threat model, controls, production hardening, known limitations |

The original architecture illustration is preserved at
[assets/system-architecture.svg](assets/system-architecture.svg).

## Status snapshot

Verified on 2026-10-30 against the local Docker Compose stack:

| Signal | Result |
| --- | --- |
| Backend test suite | **10 suites / 91 tests passing** |
| Smoke test | **46 / 46 checks passing** against the edge proxy |
| Frontend production build | Passing (`vite build`) |
| Compose configuration | CI-validated (`docker compose config`) |
| Load test (50 concurrent, 10 s) | **2,393 – 2,518 req/s**, 0 errors, p95 31 – 35 ms |
| Services | postgres, redis, migrate, app1, app2, worker, frontend, nginx all healthy |

These numbers come from the local machine and the single-VM Compose topology.
They demonstrate that the hot path is cache-dominated and that the architecture
is horizontally scalable; they are not a promise of production throughput on a
specific free-tier VM.

## Repository at a glance

```
backend/            Fastify 5 API, worker, migrations, tests
frontend/           React 18 + Vite single-page application
nginx/              Edge reverse proxy and SPA/API routing
scripts/            Deploy, backup, smoke and load-test tooling
docs/               This documentation set
legacy/             Previous FastAPI implementation (reference only)
```

## How to use this documentation

- **New to the project?** Read 01, then 02, then run the quick start in the
  root [README](../README.md).
- **Reviewing security or auth?** Read 04 and 08.
- **Deploying?** Read 06 and follow the ordered runbook.
- **Validating a change?** Read 07 for the exact commands and expected results.
- **Consuming the API?** Read 05.

## Documentation conventions

- **Verified** means the behaviour is exercised by an automated test, the smoke
  script, or a manual flow recorded during the final validation pass.
- **Configurable** means the value comes from an environment variable listed in
  `backend/src/config.js`.
- **Limitation** marks work that is intentionally out of scope or cannot be
  verified without external credentials (for example, a live Google OAuth app).
