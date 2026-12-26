# 04 — Authentication & Authorization

## Identity model

The platform has three kinds of caller:

| Caller | Credential | Scope |
| --- | --- | --- |
| Anonymous visitor | None | Create links, follow redirects, read public counters |
| Registered user | Opaque session cookie | Own links and own statistics |
| Operator / automation | `ADMIN_API_KEY` (`Authorization: Bearer` or `X-API-Key`) | Every link and platform-wide statistics |

There are no roles, teams or per-link sharing. A user sees exactly their own
rows; the operator key sees everything. Anonymous links have `user_id = NULL`
and are intentionally unmanageable after creation.

## Password authentication

### Registration

`POST /api/auth/register` with `{ email, password, name? }`.

1. Email is trimmed and lowercased, must contain `@` and be ≤ 254 characters.
2. Password must be at least `PASSWORD_MIN_LENGTH` (default **10**) and at most
   200 characters.
3. The password is hashed with **scrypt** (`hashPassword`) and only the hash is
   stored.
4. A duplicate email returns `409` based on the unique index, not a
   check-then-insert race.
5. A session is issued immediately **unless**
   `AUTH_REQUIRE_EMAIL_VERIFICATION=true`; in that case the response contains
   `requiresVerification: true` and no `Set-Cookie`.
6. If the address is unverified, a verification token is issued and an email is
   attempted. The response reports `verificationSent` truthfully (SMTP may be
   absent in development).

### Login

`POST /api/auth/login` with `{ email, password }`.

- The lookup always performs a password hash comparison, using a cached dummy
  hash when the email is unknown, so response timing does not reveal account
  existence.
- Unknown email, OAuth-only account and wrong password all return the same
  `401 Invalid email or password`.
- If verification is required and the account is unverified, login fails with
  `401 Verify your email address before signing in`.
- Success creates a new session row and sets the cookie.

### Passwords

| Property | Value |
| --- | --- |
| Algorithm | `scrypt`, N=16384, r=8, p=1, 16-byte random salt, 64-byte key, 64 MiB maxmem |
| Stored format | `scrypt$N$r$p$<salt>$<hash>` — self-describing so parameters can change later |
| Comparison | `timingSafeEqual` on derived keys |
| Minimum length | 10 characters (configurable) |
| Maximum length | 200 characters (request schema and service) |

## Sessions

```mermaid
sequenceDiagram
    participant B as Browser
    participant A as API
    participant P as PostgreSQL

    B->>A: POST /api/auth/login
    A->>P: SELECT user by email
    A->>A: verify scrypt hash (constant-time)
    A->>A: token = 32 random bytes
    A->>P: INSERT sessions(sha256(token), expires_at, ip, ua)
    A-->>B: 200 + Set-Cookie shortly_session=token; HttpOnly; SameSite=Lax; Secure
    B->>A: GET /api/links (Cookie)
    A->>P: SELECT ... WHERE token_hash = sha256(token) AND expires_at > now()
    P-->>A: user
```

| Property | Value |
| --- | --- |
| Cookie name | `SESSION_COOKIE_NAME` (default `shortly_session`) |
| Token | 32 random bytes, base64url; never stored in plaintext |
| Storage | `sessions.token_hash` = SHA-256 hex, unique |
| Attributes | `Path=/`, `HttpOnly`, `SameSite=Lax`, `Secure` when `NODE_ENV=production` |
| Lifetime | `SESSION_TTL_DAYS` (default 30), stored in `expires_at` |
| Revocation | Logout deletes one session; password reset deletes all sessions for the user |
| Purge | Worker deletes expired sessions hourly |

The frontend calls `fetch(..., { credentials: 'include' })`; CORS is configured
with `credentials: true` and an explicit origin allowlist in production.

## OAuth 2.0 (Google and GitHub)

### Flow

```mermaid
sequenceDiagram
    participant B as Browser
    participant A as API
    participant P as Provider
    participant DB as PostgreSQL

    B->>A: GET /api/auth/oauth/google
    A->>A: state = HMAC-signed {provider, nonce, exp+10m}
    A-->>B: 302 to provider + Set-Cookie shortly_oauth=state (Path=/api/auth/oauth, 10m)
    B->>P: authorization request (client_id, redirect_uri, scope, state)
    P-->>B: 302 callback?code=...&state=...
    B->>A: GET /api/auth/oauth/google/callback?code&state
    A->>A: verify cookie signature, provider, expiry, and cookie value == echoed state
    A->>P: POST token endpoint (server-side, 8 s timeout)
    P-->>A: access token
    A->>P: GET userinfo / user + emails
    A->>DB: link by provider ID, else verified email, else create user
    A->>DB: INSERT session
    A-->>B: 302 /dashboard + session cookie; clear state cookie
```

### Security properties

- **Server-side exchange.** Client secrets and provider access tokens never
  reach the browser.
- **Signed state cookie.** The state is an HMAC-SHA256 payload signed with
  `SESSION_SECRET`, scoped to `/api/auth/oauth`, valid for 10 minutes. The
  callback requires the signed cookie, matching provider, matching echoed
  state, and an unexpired `exp`.
- **Verified email required for linking.** A provider email is only trusted if
  the provider marks it verified. Google uses `email_verified`; GitHub is always
  checked through `/user/emails` and the primary verified address is selected.
  An unverified provider email is rejected rather than linked, preventing
  account takeover by claiming someone else's address.
- **No token persistence.** Provider access tokens are used for the profile
  fetch and discarded. There are no refresh tokens.
- **Failure handling.** Errors redirect to `/login?error=access_denied`,
  `invalid_state`, `missing_code` or `oauth_failed`; the state cookie is cleared
  in every failure path.
- **Timeouts.** Provider calls abort after 8 seconds and map to `502`.

### Provider setup

| Provider | Console | Authorized redirect URI |
| --- | --- | --- |
| Google | Google Cloud Console → OAuth consent screen → Credentials | `${OAUTH_CALLBACK_BASE}/api/auth/oauth/google/callback` |
| GitHub | GitHub → Settings → Developer settings → OAuth Apps | `${OAUTH_CALLBACK_BASE}/api/auth/oauth/github/callback` |

`OAUTH_CALLBACK_BASE` defaults to `BASE_URL`. Set both `*_CLIENT_ID` and
`*_CLIENT_SECRET`; production validation rejects a half-configured pair.
Providers without credentials are simply absent from
`GET /api/auth/providers`.

## Email verification and password reset

| Flow | Request | TTL | Effect |
| --- | --- | --- | --- |
| Verify email | `POST /api/auth/verify-email { token }` | 60 min | Marks `email_verified`, consumes token |
| Resend verification | `POST /api/auth/resend-verification` (signed in) | 60 min | Issues a new token if still unverified |
| Forgot password | `POST /api/auth/forgot-password { email }` | 30 min | Always `202 { accepted: true }`, whether or not the account exists |
| Reset password | `POST /api/auth/reset-password { token, password }` | 30 min | Updates hash, consumes token, revokes **all** sessions |

Tokens are 32 random bytes, stored as SHA-256 hashes, and consumed with a single
conditional update (`used_at IS NULL AND expires_at > NOW()`), making them
single-use even under concurrent requests.

### Email delivery

`AUTH_REQUIRE_EMAIL_VERIFICATION` defaults to `false` for local development. When
enabled in production, `SMTP_HOST` is mandatory (enforced by config validation).
Without SMTP, the mailer logs that delivery was skipped in development and
never writes token bodies to production logs. Verification/reset links point at
`APP_URL` (`/verify-email?token=...`, `/reset-password?token=...`).

## Development sign-in

`GET /api/auth/dev-login?email=...` is available only when
`AUTH_DEV_LOGIN=true` **and** `NODE_ENV !== 'production'`. It creates the user if
missing, marks the email verified, issues a session and redirects to
`/dashboard`. This exists so local flows can be tested without provider
credentials; production validation forces `AUTH_DEV_LOGIN=false`.

## Authorization rules

### Public endpoints

| Endpoint | Notes |
| --- | --- |
| `GET /:code` | Redirect; no auth |
| `POST /api/shorten` | Optional session: if present, the link is owned |
| `GET /api/public/stats` | Only total/active links and total clicks |
| `GET /api/auth/providers`, `/api/auth/me`, `/api/auth/oauth/*`, `/api/auth/dev-login` | Sign-in surface |
| `GET /health*`, `GET /` | Probes and service banner |
| `GET /metrics` | Only with `METRICS_TOKEN` unless `METRICS_PUBLIC=true` |

### Authenticated endpoints

| Endpoint | User | Operator key |
| --- | --- | --- |
| `GET /api/links` | Own links only | All links |
| `GET /api/links/:code` | Own link, else `404` | Any link |
| `PATCH /api/links/:code` | Own link | Any link |
| `DELETE /api/links/:code` | Own link | Any link |
| `GET /api/stats` | Own aggregates | Platform aggregates |
| `POST /api/auth/resend-verification` | Session only | Not applicable |

Implementation detail: `scopeOf(request)` returns `null` for an admin key and
`request.auth.user.id` otherwise. Every management SQL statement carries the
optional `user_id` predicate, so scoping is enforced in the query rather than in
a post-fetch filter. A cross-user read returns `404 Not Found`, not `403`, to
avoid disclosing that the code exists.

### CSRF and origin checks

1. **SameSite=Lax** on the session cookie blocks cross-site unsafe requests.
2. **Origin allowlist** — for `POST`, `PUT`, `PATCH`, `DELETE`, if an `Origin`
   header is present it must equal `BASE_URL`, `APP_URL`, or an entry in
   `CORS_ORIGINS`; otherwise `403`. CLI clients that omit `Origin` are allowed.
3. **OAuth state** double-submit plus signature, described above.

This is defence in depth: the browser will also block cross-origin reads
because CORS only reflects allowed origins, while the auth hook rejects the
write itself.

## Configuration reference

| Variable | Default | Purpose |
| --- | --- | --- |
| `SESSION_SECRET` | dev-only placeholder; required ≥ 32 chars in production | HMAC key for OAuth state |
| `SESSION_COOKIE_NAME` | `shortly_session` | Cookie name |
| `SESSION_TTL_DAYS` | `30` | Session lifetime |
| `AUTH_DEV_LOGIN` | `true` outside production | Enable dev sign-in |
| `AUTH_REQUIRE_EMAIL_VERIFICATION` | `false` | Gate login on verified email |
| `PASSWORD_MIN_LENGTH` | `10` | Password policy |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | empty | Enable Google |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | empty | Enable GitHub |
| `OAUTH_CALLBACK_BASE` | `BASE_URL` | Public origin used in redirect URIs |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_SECURE` / `SMTP_USER` / `SMTP_PASS` | empty / 587 / false | Email delivery |
| `MAIL_FROM` | `Shortly <no-reply@localhost>` | From header |
| `RATE_LIMIT_AUTH_MAX` / `RATE_LIMIT_AUTH_WINDOW_MS` | `20` / `300000` | Auth endpoint throttle per IP |
| `APP_URL` | `BASE_URL` or `http://localhost:5173` | Browser origin for redirects and email links |

Production validation refuses to start when:

- `ADMIN_API_KEY` is missing, shorter than 24 characters, or a placeholder.
- The database password is a placeholder or shorter than 12 characters.
- `BASE_URL` is not HTTPS (loopback HTTP is tolerated for local Compose).
- `AUTH_DEV_LOGIN` is still enabled.
- `SESSION_SECRET` is missing, shorter than 32 characters, or the dev default.
- Email verification is required without `SMTP_HOST`.
- Only one half of an OAuth client ID/secret pair is set.

## Known limitations

- No MFA, passkeys, account deletion, email change or data export.
- No per-user API keys or OAuth scopes; the operator key is global.
- OAuth access tokens are not stored, so there is no provider API integration
  beyond profile retrieval.
- `sessions.last_seen_at` exists but is not updated per request, by design, to
  avoid a write on every authenticated call.
