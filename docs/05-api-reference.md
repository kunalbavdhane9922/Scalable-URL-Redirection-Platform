# 05 — API Reference

Base URL in local Compose: `http://localhost:8080` (Nginx edge). In production it
is the public `BASE_URL`, for example `https://go.example.com`.

All request and response bodies are JSON unless stated otherwise. Timestamps are
ISO-8601 UTC.

## Conventions

### Response headers

| Header | Meaning |
| --- | --- |
| `X-Request-Id` | Correlation ID; echoes a valid inbound `X-Request-Id` or generates a UUID |
| `Retry-After` | Present on `429` and `503` |
| `Cache-Control: private, no-cache, no-store, must-revalidate` | Redirect responses only |
| `X-Robots-Tag: noindex` | Redirect responses only |

### Error shape

```json
{
  "statusCode": 404,
  "error": "NOT_FOUND",
  "message": "Short URL not found",
  "requestId": "8f14e45f-ea0d-4c1b-9a2f-1e2d3c4b5a69"
}
```

| Status | Typical `error` | Meaning |
| --- | --- | --- |
| `400` | `VALIDATION_ERROR` | Schema, URL, alias, expiry or parameter validation failed |
| `401` | `UNAUTHORIZED` | No session and no API key, or invalid credentials |
| `403` | `FORBIDDEN` | Invalid API key or disallowed `Origin` |
| `404` | `NOT_FOUND` | Unknown code, or a link the caller does not own |
| `409` | `CONFLICT` | Custom alias already taken or random codes exhausted |
| `410` | `Gone` | Link disabled or expired (redirect endpoint) |
| `429` | `RATE_LIMIT_EXCEEDED` | Per-IP rate limit exceeded |
| `500` | `INTERNAL_ERROR` | Unexpected failure; details are logged, not returned |
| `502` | `UPSTREAM_ERROR` | OAuth provider failure |
| `503` | `SERVICE_UNAVAILABLE` | Database circuit open, overload, or readiness failure |

Validation errors from Fastify's schema compiler are normalised to the same
shape. Auth endpoints use readable error text such as `Invalid email or
password`.

### Authentication

Either:

```http
Cookie: shortly_session=<opaque-token>
```

or:

```http
Authorization: Bearer <ADMIN_API_KEY>
```

`X-API-Key: <ADMIN_API_KEY>` is also accepted. A valid session takes precedence
over the key.

### Rate limits (defaults)

| Group | Limit | Window | Applies to |
| --- | --- | --- | --- |
| Redirect | 1,200 / IP | 60 s | Global default, including `/:code` |
| Shorten | 20 / IP | 60 s | `POST /api/shorten` |
| Manage | 240 / IP | 60 s | `/api/links*`, `/api/stats` |
| Auth | 20 / IP | 300 s | Register, login, verification, reset, OAuth, dev login |
| Public stats | 120 / IP | 60 s | `/api/public/stats` |
| Health / metrics | Unlimited | — | Probes and scrape endpoint |

Limits are stored in Redis and shared across API instances. If Redis is
unavailable the limiter fails **open** (`skipOnError: true`), favouring
availability over strict enforcement.

## Redirect

### `GET /:code`

| Query / path | Description |
| --- | --- |
| `code` | 1–32 characters from `[A-Za-z0-9_-]` |

Success:

```http
HTTP/1.1 302 Found
Location: https://example.com/target
Cache-Control: private, no-cache, no-store, must-revalidate
X-Robots-Tag: noindex
```

Failures:

| Status | When |
| --- | --- |
| `404` | Invalid format, unknown code (including negatively cached) |
| `410` | `status=disabled` or `status=expired`, or `expires_at` in the past |
| `429` | Redirect rate limit exceeded |
| `503` | Database lookup failed and the circuit is open; `Retry-After: 2` |

Example:

```bash
curl -i http://localhost:8080/abc1234
```

## Shorten

### `POST /api/shorten`

Public. If a valid session cookie is present, the link is owned by that user;
otherwise `user_id` stays `NULL`. The admin API key is deliberately ignored here.

Request:

```json
{
  "url": "https://example.com/a/long/path?utm_source=docs",
  "expiresAt": "2026-12-31T23:59:59.000Z",
  "customAlias": "launch-2026"
}
```

| Field | Required | Constraints |
| --- | --- | --- |
| `url` | Yes | Absolute `http`/`https` URL, ≤ 2,048 chars |
| `expiresAt` | No | ISO-8601 date-time in the future; `null` clears/omits |
| `customAlias` | No | 3–32 chars `[A-Za-z0-9_-]`, not reserved, unique |

Reserved aliases include `api`, `health`, `metrics`, `dashboard`, `admin`,
`login`, `signup`, `register`, `forgot-password`, `reset-password`,
`verify-email`, `assets`, `static`, `favicon.ico`, `robots.txt`, `sitemap.xml`,
`manifest.json`, `well-known`, `_next`, `docs`, `openapi`, `redoc`.

Response `201`:

```json
{
  "id": "42",
  "shortCode": "launch-2026",
  "shortUrl": "https://go.example.com/launch-2026",
  "originalUrl": "https://example.com/a/long/path?utm_source=docs",
  "status": "active",
  "createdAt": "2026-10-30T12:00:00.000Z",
  "expiresAt": "2026-12-31T23:59:59.000Z",
  "owned": true
}
```

`owned` is `true` only when a session was used. Anonymous creations return
`false` and cannot be managed later.

Examples:

```bash
# Anonymous
curl -sS -X POST http://localhost:8080/api/shorten \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com"}'

# Owned (cookie jar)
curl -sS -c cookies.txt -X POST http://localhost:8080/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"you@example.com","password":"correct horse battery staple"}'

curl -sS -b cookies.txt -X POST http://localhost:8080/api/shorten \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com/private","customAlias":"my-link"}'
```

## Link management

All endpoints require a session or the operator key. Users are scoped to their
own rows; the operator key has global scope. Another user's code returns `404`.

### `GET /api/links`

Query parameters:

| Name | Type | Default | Notes |
| --- | --- | --- | --- |
| `page` | integer ≥ 1 | `1` | |
| `limit` | integer 1–100 | `20` | |
| `q` | string ≤ 100 | — | Case-insensitive search on code and destination (`pg_trgm`) |
| `status` | `active` \| `disabled` \| `expired` | — | Omit for all |

Response `200`:

```json
{
  "items": [
    {
      "id": "42",
      "shortCode": "launch-2026",
      "shortUrl": "https://go.example.com/launch-2026",
      "originalUrl": "https://example.com/a/long/path",
      "status": "active",
      "createdAt": "2026-10-30T12:00:00.000Z",
      "updatedAt": "2026-10-30T12:00:00.000Z",
      "expiresAt": null,
      "clickCount": 128,
      "lastClickedAt": "2026-10-30T12:30:00.000Z"
    }
  ],
  "pagination": { "page": 1, "limit": 20, "total": 1, "totalPages": 1 }
}
```

### `GET /api/links/:code`

Returns the link plus its 30 most recent daily click rows and the top 20
breakdown rows per dimension.

```json
{
  "id": "42",
  "shortCode": "launch-2026",
  "shortUrl": "https://go.example.com/launch-2026",
  "originalUrl": "https://example.com/a/long/path",
  "status": "active",
  "createdAt": "2026-10-30T12:00:00.000Z",
  "updatedAt": "2026-10-30T12:00:00.000Z",
  "expiresAt": null,
  "clickCount": 128,
  "lastClickedAt": "2026-10-30T12:30:00.000Z",
  "userId": "7",
  "dailyClicks": [{ "click_date": "2026-10-30T00:00:00.000Z", "click_count": 128 }],
  "breakdown": [
    { "dimension": "device", "value": "desktop", "count": 90 },
    { "dimension": "referrer", "value": "news.ycombinator.com", "count": 42 }
  ]
}
```

`userId` is `null` for anonymous links. The operator key can read any code.

### `PATCH /api/links/:code`

Changes the destination and/or expiry. At least one property is required.
Sending `expiresAt: null` clears the expiry.

```json
{
  "url": "https://example.com/new-destination",
  "expiresAt": "2027-01-31T00:00:00.000Z"
}
```

Response `200`:

```json
{
  "shortCode": "launch-2026",
  "originalUrl": "https://example.com/new-destination",
  "status": "active",
  "expiresAt": "2027-01-31T00:00:00.000Z",
  "updatedAt": "2026-10-30T12:35:00.000Z"
}
```

`404` means not found, not owned, or no longer active. Caches are invalidated
before the response, so the next redirect uses the new target.

### `DELETE /api/links/:code`

Soft-deletes the link. Response `204 No Content`. Subsequent redirects return
`410 Gone`. Repeating the call returns `404`.

```bash
curl -sS -b cookies.txt -X DELETE http://localhost:8080/api/links/launch-2026 -i
```

## Statistics

### `GET /api/stats`

Requires auth. Scoped to the caller's links for a user, or platform-wide for the
operator key.

```json
{
  "totalLinks": 120,
  "activeLinks": 98,
  "disabledLinks": 10,
  "expiredLinks": 12,
  "totalClicks": 45210,
  "linksLast24h": 6,
  "clicksSeries": [{ "date": "2026-10-30T00:00:00.000Z", "clicks": 1200 }],
  "topLinks": [
    { "shortCode": "launch-2026", "originalUrl": "https://example.com", "clickCount": 9000 }
  ],
  "cache": { "l1": { "positive": {}, "negative": {}, "gone": {} }, "inflightRequests": 0 },
  "uptimeSeconds": 3600
}
```

The exact shape inside `cache.l1` is process-local diagnostics; treat it as
informational and not a stable contract.

### `GET /api/public/stats`

Anonymous, non-sensitive counters for the landing page:

```json
{ "totalLinks": 120, "totalClicks": 45210, "activeLinks": 98, "uptimeSeconds": 3600 }
```

## Authentication

| Method | Path | Body | Success |
| --- | --- | --- | --- |
| `GET` | `/api/auth/providers` | — | `200 { providers: ["google","github"], devLogin, password, requireEmailVerification }` |
| `GET` | `/api/auth/me` | — | `200 { user }` or `401` |
| `POST` | `/api/auth/register` | `{ email, password, name? }` | `201 { user, verificationSent, requiresVerification }` + cookie unless verification is required |
| `POST` | `/api/auth/login` | `{ email, password }` | `200 { user }` + cookie |
| `POST` | `/api/auth/logout` | — | `204` + cleared cookie |
| `POST` | `/api/auth/verify-email` | `{ token }` | `200 { user }` |
| `POST` | `/api/auth/resend-verification` | — (session) | `200 { verificationSent }` or `{ alreadyVerified: true }` |
| `POST` | `/api/auth/forgot-password` | `{ email }` | `202 { accepted: true }` always |
| `POST` | `/api/auth/reset-password` | `{ token, password }` | `200 { reset: true }` |
| `GET` | `/api/auth/oauth/:provider` | — | `302` to provider + state cookie |
| `GET` | `/api/auth/oauth/:provider/callback` | — | `302 /dashboard` + session, or `302 /login?error=...` |
| `GET` | `/api/auth/dev-login` | `?email=` optional | `302 /dashboard` + session (non-production only) |

The public user object:

```json
{
  "id": "7",
  "email": "you@example.com",
  "emailVerified": true,
  "name": "You",
  "avatarUrl": null,
  "createdAt": "2026-10-30T12:00:00.000Z",
  "lastLoginAt": "2026-10-30T12:30:00.000Z"
}
```

OAuth `:provider` must be `google` or `github` and must be configured, otherwise
`400`. Callback error codes: `access_denied`, `invalid_state`, `missing_code`,
`oauth_failed`.

## Operations

| Method | Path | Auth | Behaviour |
| --- | --- | --- | --- |
| `GET` | `/` | None | Service banner `{ service, status, docs, version }` (direct API access; the edge serves the SPA at `/`) |
| `GET` | `/health/live` | None | `200 { status: "alive", uptime }`; never touches dependencies |
| `GET` | `/health/ready` | None | `200` when PostgreSQL responds within 1.5 s, else `503`; Redis is reported but optional |
| `GET` | `/health` | None | Combined human/UI view with the same readiness rule |
| `GET` | `/health/metrics` | None | Process-local cache sizes, pool counts, memory, CPU |
| `GET` | `/metrics` | `METRICS_TOKEN` or `METRICS_PUBLIC=true` | Prometheus exposition; otherwise `404` |

`/health/ready` response:

```json
{
  "status": "ready",
  "timestamp": "2026-10-30T12:00:00.000Z",
  "checks": { "database": "healthy", "redis": "healthy" }
}
```

Redis values: `healthy`, `degraded` (client not ready), `unhealthy` (ping
failed). A Redis problem does not fail readiness because redirects can fall back
to PostgreSQL and rate limiting fails open. The worker has its own liveness
endpoint on `WORKER_HEALTH_PORT` (default `3001`).

## HTTP behaviour worth knowing

- **CORS.** Production reflects only `APP_URL`, `BASE_URL` and `CORS_ORIGINS`,
  with credentials enabled. Development reflects any origin.
- **Body limit.** 16 KiB per request. Nginx also caps at 64 KiB.
- **Parameter length.** Router caps a single path parameter at 64 characters.
- **Timeouts.** Request timeout 15 s, keep-alive 72 s, connection 10 s.
- **Compression.** Nginx gzips JS, JSON, CSS, XML, SVG and text.
- **HEAD/OPTIONS.** Handled by Fastify/CORS for the routes that define them; the
  documented surface is the methods listed above.
