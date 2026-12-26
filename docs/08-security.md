# 08 — Security

## Trust boundaries

```mermaid
flowchart LR
    U[Untrusted<br/>browser / API client] -->|HTTPS| CF[Cloudflare<br/>TLS, WAF]
    CF -->|tunnel| N[Nginx edge]
    N -->|private Docker network| A[Fastify API]
    A -->|password auth| P[(PostgreSQL)]
    A -->|password auth| R[(Redis)]
    W[Worker] --> P
    W --> R
```

- The browser and everything it sends are untrusted.
- Nginx and the API validate independently; the API never assumes the edge
  sanitised input.
- PostgreSQL and Redis are only reachable on the private Compose network and
  require passwords. They do not speak TLS inside the network.
- Cloudflare provides TLS and DDoS/WAF; the origin has no public port when the
  tunnel profile is used.

## Threat model and controls

| Threat | Control | Where |
| --- | --- | --- |
| Password theft from a DB dump | scrypt hashes with per-password salts; no plaintext or reversible storage | `utils/passwords.js` |
| Credential stuffing | Auth endpoints limited to 20 requests / 5 min / IP; generic login errors; no account-existence signal | `config.js`, `routes/auth.js`, `services/auth-service.js` |
| Session theft | Opaque 32-byte token, only SHA-256 stored server-side; `HttpOnly`, `SameSite=Lax`, `Secure` in production; 30-day expiry; logout deletes the row; reset deletes all sessions | `utils/cookies.js`, `services/auth-service.js` |
| CSRF | SameSite=Lax plus an Origin allowlist on unsafe methods; OAuth state is signed and double-submitted | `plugins/auth.js`, `routes/auth.js` |
| OAuth login CSRF / mix-up | 10-minute HMAC-signed state cookie bound to provider, compared to the echoed state; cleared on every path | `routes/auth.js`, `utils/cookies.js` |
| Account takeover via OAuth email | Provider email must be verified; GitHub always checked via `/user/emails`; unverified emails are rejected, not linked | `services/auth-service.js`, `services/oauth-service.js` |
| Token replay (verification/reset) | 32-byte tokens stored as SHA-256, single-use conditional update, short TTL, deleted/purged after use | `services/auth-service.js`, `db/auth-queries.js` |
| User enumeration | Forgot-password always returns `202`; login uses a dummy hash for unknown emails and identical failures | `routes/auth.js`, `services/auth-service.js` |
| Cross-user data access | Every management query carries the owner predicate; cross-user reads return `404`; the operator key is the only global scope | `routes/links.js`, `db/queries.js` |
| Privilege escalation via key comparison timing | Constant-time comparison of equal-length buffers | `plugins/auth.js` |
| SQL injection | Parameterised queries everywhere; dynamic list query builds placeholders and a fixed WHERE shape; no string interpolation of user values | `db/queries.js`, `services/url-service.js` |
| XSS | React escapes rendered content; no `dangerouslySetInnerHTML`, `innerHTML` or `eval` in the codebase; JSON responses set `application/json` | `frontend/src`, Fastify |
| Malicious URL schemes | Only `http` and `https`; `javascript:`, `data:`, `file:` rejected; 2,048-char cap; hostname required | `utils/validation.js` |
| Route shadowing via aliases | Reserved alias list prevents `api`, `dashboard`, `login`, `health`, `metrics`, `assets`, etc. | `utils/validation.js` |
| Cache poisoning | Keys are derived from validated codes; values come from the database, not request headers; redirects are `no-store` | `routes/redirect.js` |
| Brute force / scraping | Per-IP Redis rate limits on redirect, shorten, management and auth; negative caching makes invalid-code scans cheap | `plugins/rate-limit.js` |
| Resource exhaustion | 16 KiB body limit, 64-char path parameter cap, 15 s request timeout, connection limits, under-pressure load shedding at 2 s event-loop delay / 1.5 GB / 99% ELU | `server.js` |
| Database outage cascade | Circuit breaker opens after 5 failures for 5 s and fails fast with `503` | `utils/circuit-breaker.js` |
| Log leakage | pino redacts `authorization`, `x-api-key`, `cookie`, `set-cookie`; reset/verification tokens are never logged in production | `server.js`, `services/mailer.js` |
| Insecure deploy | Production validation refuses weak/missing secrets, non-HTTPS `BASE_URL`, dev login, missing SMTP when verification is on, half-configured OAuth | `config.js` |
| Metrics disclosure | `/metrics` returns `404` without `METRICS_TOKEN`; the edge also requires a credential header | `plugins/metrics.js`, `nginx/nginx.conf` |
| Internal service exposure | Only Nginx binds a host port, on `127.0.0.1`; PostgreSQL/Redis publish no ports | `docker-compose.yml` |

## Authentication and session details

- **Passwords:** scrypt, per-password salt, constant-time verification, minimum
  10 characters. The dummy-hash path equalises timing for unknown emails.
- **Sessions:** opaque tokens, not JWTs. There is no signing key to leak and no
  client-side authorisation claims to forge. Revocation is a row delete.
- **Cookies:** `HttpOnly` prevents script access; `SameSite=Lax` blocks
  cross-site POSTs; `Secure` is forced in production; `Path=/`.
- **OAuth:** authorization-code flow with server-side exchange. Client secrets
  and provider tokens stay on the server. Provider calls time out after 8 s.
- **Email tokens:** hashed at rest, single-use, 60 min verification / 30 min
  reset. Reset revokes every session, so a stolen session does not survive a
  password change.

## Authorization model

| Principal | Can read | Can write |
| --- | --- | --- |
| Anonymous | Public stats, redirects | Create unowned links |
| User | Own links, own stats | Own links (create, retarget, expiry, disable) |
| Operator key | All links, platform stats | All links; global management |

Authorisation is enforced in SQL predicates, not by filtering after fetch. The
`scopeOf()` helper returns `null` for the operator and the user ID otherwise, and
that value is bound into every management query. A request for another user's
code returns the same `404` as a nonexistent code, preventing existence leaks.

## Input validation

| Input | Rules |
| --- | --- |
| Destination URL | Absolute, `http`/`https`, valid hostname, ≤ 2,048 chars, normalised via `new URL()` |
| Custom alias | 3–32 chars, `[A-Za-z0-9_-]`, not reserved, unique |
| Short code | 1–32 chars, `[A-Za-z0-9_-]`, cheaply rejected before any lookup |
| Expiry | ISO-8601, must be in the future; `null` clears |
| Email | Trimmed/lowercased, contains `@`, ≤ 254 chars |
| Password | 10–200 chars |
| Pagination | `page ≥ 1`, `limit` 1–100 |
| Search | ≤ 100 chars, parameterised `ILIKE`/trigram query |
| JSON body | 16 KiB cap, schema with `additionalProperties: false` |

## Secrets and configuration

Required production secrets: `ADMIN_API_KEY`, `SESSION_SECRET`, `PGPASSWORD`,
`REDIS_PASSWORD`. Generate with `openssl rand -hex 32`. The process refuses to
start if any is a placeholder or too short, if `BASE_URL` is not HTTPS, if dev
login is enabled, or if OAuth is half-configured.

Secrets live in `.env` (gitignored) and are injected as container environment
variables. They are visible to anyone who can run `docker inspect` or read the
process environment on the host. For stronger isolation, use Docker secrets or
a managed secret store and mount them as files.

`SESSION_SECRET` rotation invalidates in-flight OAuth state cookies (users retry
sign-in); it does **not** invalidate sessions, which are opaque database rows.
Rotate `ADMIN_API_KEY` by updating `.env` and restarting the API containers.

## Privacy

- Analytics store the **referrer hostname**, not the full referrer URL.
- Device is a coarse class (`mobile`, `tablet`, `desktop`, `bot`, `unknown`).
- Country comes from Cloudflare's `CF-IPCountry`; the IP itself is not stored
  with clicks.
- Session rows store IP and user agent for audit; user agent is truncated to
  300 chars.
- Email is the only direct identifier in the application tables.
- Backups contain all of the above; protect them accordingly.

## Known security limitations

1. **Open redirect by design.** The service redirects to user-supplied
   destinations. There is no reputation blocklist, malware scanning or
   interstitial page. Abuse must be handled with policy, domain reputation
   monitoring and the ability to disable links. Do not operate a public
   shortener without an abuse process.
2. **No CSP at the edge.** Nginx sets `X-Content-Type-Options`, `X-Frame-Options`,
   `Referrer-Policy` and `Permissions-Policy`, but no Content-Security-Policy.
   Adding a strict CSP is recommended once asset origins are final.
3. **No MFA or step-up authentication.** A stolen password plus session is
   sufficient.
4. **Rate limits are per IP.** Distributed credential stuffing can spread across
   IPs. Add per-account counters or an upstream WAF rule if this matters.
5. **No account lockout.** Rate limits throttle, but accounts are not locked
   after repeated failures.
6. **No admin audit trail beyond logs.** Operator actions are logged with the
   application logger but not persisted to an audit table.
7. **Internal traffic is plaintext.** PostgreSQL and Redis are isolated on the
   Docker network but do not use TLS. Host-level compromise or network sniffing
   inside the host would expose credentials and data.
8. **No automated dependency or image scanning.** Lockfiles and `npm ci` are
   used, but there is no Dependabot/Snyk/Trivy gate in CI.
9. **No CSRF token.** The design relies on SameSite=Lax plus Origin checking.
   This is solid for modern browsers; a token-based scheme would add defence for
   legacy clients.
10. **Metrics token comparison is not constant-time.** The value is a
    high-entropy scrape secret and the endpoint is also edge-protected, so the
    practical risk is low.
11. **`/health/metrics` is unauthenticated.** It exposes process-local cache
    sizes, pool counts and memory. The edge exposes `/health/*` publicly; if
    this is sensitive in your environment, block it at Nginx or Cloudflare.
12. **OAuth live flow not exercised with real credentials** in this environment;
    provider-side configuration errors will only surface on the first real
    sign-in.

## Pre-production checklist

- [ ] Generate fresh secrets; never reuse the example placeholders.
- [ ] Set `AUTH_DEV_LOGIN=false` and confirm the API starts (validation enforces it).
- [ ] Serve over HTTPS with `BASE_URL` matching the public hostname.
- [ ] Configure `METRICS_TOKEN` or leave `/metrics` private.
- [ ] Register exact OAuth callback URLs and test both providers.
- [ ] Configure SMTP before enabling `AUTH_REQUIRE_EMAIL_VERIFICATION`.
- [ ] Restrict origin access to Cloudflare if the VM has a public IP.
- [ ] Schedule and test database backups, including a restore drill.
- [ ] Add a CSP at the edge and review the Cloudflare WAF rules.
- [ ] Decide and document an abuse/phishing takedown process.
- [ ] Put the short domain on a dedicated hostname, not your primary brand
      domain, to limit reputational damage from malicious links.
