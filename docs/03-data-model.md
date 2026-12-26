# 03 — Data Model

## Entity–relationship diagram

```mermaid
erDiagram
    users ||--o{ oauth_accounts : "links identities"
    users ||--o{ sessions : "owns"
    users ||--o{ auth_tokens : "owns"
    users ||--o{ urls : "owns (optional)"
    urls ||--o{ click_analytics : "daily counts"
    urls ||--o{ click_breakdown : "dimension counts"
    urls ||--o{ outbox : "lifecycle events (by code)"

    users {
        bigint id PK
        text email UK
        boolean email_verified
        text name
        text avatar_url
        text password_hash "nullable for OAuth-only"
        timestamptz created_at
        timestamptz updated_at
        timestamptz last_login_at
    }

    urls {
        bigint id PK
        varchar short_code UK
        text original_url
        varchar status "active | disabled | expired"
        timestamptz created_at
        timestamptz updated_at
        timestamptz expires_at "nullable"
        bigint user_id FK "nullable = anonymous"
        bigint click_count
        timestamptz last_clicked_at
        varchar owner_id "legacy, unused"
    }

    oauth_accounts {
        bigint id PK
        varchar provider "google | github"
        text provider_user_id
        bigint user_id FK
        timestamptz created_at
    }

    sessions {
        bigint id PK
        text token_hash UK "SHA-256"
        bigint user_id FK
        timestamptz created_at
        timestamptz last_seen_at
        timestamptz expires_at
        inet ip
        text user_agent
    }

    auth_tokens {
        bigint id PK
        bigint user_id FK
        varchar kind "verify_email | reset_password"
        text token_hash UK
        timestamptz created_at
        timestamptz expires_at
        timestamptz used_at
    }

    outbox {
        bigint id PK
        varchar event_type
        jsonb payload
        timestamptz created_at
        timestamptz published_at
        int retries
        timestamptz claimed_at
    }

    click_analytics {
        bigint id PK
        varchar short_code
        date click_date
        bigint click_count
    }

    click_breakdown {
        bigint id PK
        varchar short_code
        date click_date
        varchar dimension "referrer | device | country"
        varchar value
        bigint count
    }
```

`outbox` has no foreign key to `urls`; it is a generic event log keyed by the
short code inside its JSON payload. That keeps the relay independent of link
deletion and allows future event types.

## Tables

### `urls`

The core mapping and the only table on the redirect hot path.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `BIGSERIAL` | Internal identifier returned to clients as a string |
| `short_code` | `VARCHAR(20)` | Unique; random 7-char code or user alias (3–32, but DB column is 20, so aliases longer than 20 are rejected by the insert) |
| `original_url` | `TEXT` | Normalised absolute URL, ≤ 2,048 chars |
| `status` | `VARCHAR(20)` | `active`, `disabled`, `expired` |
| `created_at` / `updated_at` | `TIMESTAMPTZ` | UTC timestamps |
| `expires_at` | `TIMESTAMPTZ` | Nullable; must be in the future when set |
| `user_id` | `BIGINT` → `users.id` | Nullable; `ON DELETE SET NULL` so a deleted account leaves anonymous links |
| `click_count` | `BIGINT` | Denormalised counter maintained by the analytics worker |
| `last_clicked_at` | `TIMESTAMPTZ` | Updated with the counter batch |
| `owner_id` | `VARCHAR(255)` | Legacy from migration 001; not read or written by the application |

**State machine**

```mermaid
stateDiagram-v2
    [*] --> active: create
    active --> disabled: DELETE /api/links/:code
    active --> expired: expiry cleanup / authoritative check
    disabled --> [*]: retained for history
    expired --> [*]: retained for history
```

There is no re-enable endpoint. A disabled link stays disabled; create a new
link instead.

### `users`

| Column | Notes |
| --- | --- |
| `email` | Stored normalised (trimmed, lowercase); unique index |
| `email_verified` | Set by verification token or a verified OAuth provider email |
| `password_hash` | `scrypt` hash; `NULL` for OAuth-only accounts |
| `name`, `avatar_url` | Optional profile data from registration or provider |
| `last_login_at` | Touched on password login, OAuth sign-in and dev login |

### `oauth_accounts`

One row per provider identity. `UNIQUE (provider, provider_user_id)` prevents a
provider account from linking twice. `ON DELETE CASCADE` from `users`.

Linking order during sign-in:

1. Match `(provider, provider_user_id)`; if found, use that user.
2. Otherwise require a verified email from the provider.
3. Match an existing user by normalised email; if found and unverified, mark it
   verified (the provider has proven ownership).
4. Otherwise create a new verified user.
5. Insert the provider identity and touch `last_login_at`.

### `sessions`

Opaque sessions. The raw token exists only in the browser cookie; the database
stores `SHA-256(token)`. Lookup is an indexed equality check on `token_hash`.

| Column | Notes |
| --- | --- |
| `token_hash` | Unique; 32 random bytes hashed |
| `expires_at` | Created at `now + SESSION_TTL_DAYS` (default 30 days) |
| `ip`, `user_agent` | Recorded for audit; user agent truncated to 300 chars |
| `last_seen_at` | Present in the schema; not updated on every request (avoids a write per redirect/navigation) |

Expired sessions are purged hourly by the worker.

### `auth_tokens`

Single-use tokens for verification and reset. Only the hash is stored.

| Kind | TTL | Consumption |
| --- | --- | --- |
| `verify_email` | 60 minutes | Atomically marks `used_at`, sets `users.email_verified = true` |
| `reset_password` | 30 minutes | Atomically marks `used_at`, updates the hash, deletes **all** sessions |

Consumption is a single conditional `UPDATE ... WHERE used_at IS NULL AND
expires_at > NOW() RETURNING user_id`, so two concurrent clicks cannot both
succeed.

### `outbox`

Transactional outbox for lifecycle events:

| Event | Written by | Payload |
| --- | --- | --- |
| `link_created` | Shorten | `shortCode`, `originalUrl`, `createdAt` |
| `link_updated` | Retarget/expiry change | `shortCode`, `newUrl`, `expiresAt`, `updatedAt` |
| `link_disabled` | Disable | `shortCode`, `disabledAt` |

The relay claims rows with `FOR UPDATE SKIP LOCKED`, publishes to Redis Streams
and sets `published_at`. A failed publish clears `claimed_at`, increments
`retries`, and the row is retried; after `QUEUE_MAX_RETRIES` the relay marks it
published (dead-letters it) so one bad event cannot block the queue forever.

### `click_analytics`

One row per `(short_code, click_date)` with a unique constraint. Upserts add to
`click_count`. The dashboard reads the most recent 30 days.

### `click_breakdown`

One row per `(short_code, click_date, dimension, value)`. Dimensions are
`referrer`, `device`, and `country` (country only when `CF-IPCountry` is
present). Values are truncated to 120 chars. This powers the "top sources /
devices / countries" view without scanning raw events.

## Indexes and why they exist

| Index | Purpose |
| --- | --- |
| `urls.short_code` unique | Collision protection and O(log n) redirect lookup |
| `urls(expires_at) WHERE status='active' AND expires_at IS NOT NULL` | Expiry cleanup batch scan |
| `urls(user_id, created_at DESC) WHERE user_id IS NOT NULL` | Owner dashboard listing |
| `urls(user_id, status)` | Owner + status filter |
| `urls(created_at DESC)`, `urls(status, created_at DESC)` | Platform listing and filters |
| `urls(click_count DESC)` | Top-links query |
| `urls.original_url` GIN `pg_trgm` | Substring search on destinations |
| `click_analytics(short_code)` | Per-link series |
| `click_analytics(click_date DESC)` | Platform time series |
| `click_breakdown(short_code, dimension)` | Per-link breakdown |
| `outbox(created_at) WHERE published_at IS NULL` | Relay polling |
| `oauth_accounts(provider, provider_user_id)` unique | Identity lookup |
| `sessions.token_hash` unique, `sessions.user_id`, `sessions.expires_at` | Session validation, user revocation, purge |
| `auth_tokens.token_hash` unique, `(user_id, kind)` | Single-use consumption and resend |
| `users.email` unique | Registration conflict and OAuth email matching |

`pg_trgm` is created by migration 002. If the database user lacks permission to
create extensions, the migration fails; grant the role extension rights or
pre-create the extension.

## Consistency and concurrency

- **Link + event atomicity.** The `urls` insert/update and the `outbox` insert
  share a transaction. Either both commit or neither does.
- **Alias collisions.** The unique index is the arbiter. Random codes retry up
  to 5 times; aliases return `409` immediately.
- **Outbox claims.** `FOR UPDATE SKIP LOCKED` allows multiple relays without
  double publishing; stale claims older than 60 s are reclaimable.
- **Analytics idempotency.** Events are at-least-once, so a redelivered batch
  could double-count. The trade-off is deliberate: analytics are approximate,
  while link state and ownership are exact. Reducing duplicates further would
  require an event-ID dedupe table.
- **Cache coherence.** PostgreSQL commits before Redis invalidation. A reader
  that repopulates between commit and invalidation can briefly restore the old
  value; the bounded TTL and Pub/Sub eviction correct it.

## Retention

| Data | Retention |
| --- | --- |
| Active links | Until disabled or expired |
| Disabled/expired links | Retained (soft state) for history; no automatic deletion |
| Anonymous links | Retained until expiry/disable; never attached to a user |
| Sessions | 30 days, then purged hourly |
| Auth tokens | 60 or 30 minutes; expired/used rows purged hourly |
| Outbox | Rows retained after publish (useful audit trail); no cleanup job |
| Click analytics / breakdown | No automatic deletion; grows with traffic |

Operators should add a retention policy for `outbox`, `click_analytics` and
`click_breakdown` before running at high volume for years. This is listed as a
limitation rather than silently assumed.

## Known schema issue

`urls.short_code` is `VARCHAR(20)`, while alias validation allows up to 32
characters. An alias of 21–32 characters passes request validation but fails the
insert at the database. Until a migration widens the column to `VARCHAR(32)`
(and the analytics code columns with it), treat 20 characters as the practical
alias limit. This is recorded here so the documented 3–32 range is not mistaken
for verified behaviour.

## Migrations

- Files are applied in lexical order from `backend/src/db/migrations`.
- A PostgreSQL advisory lock (`482001337`) serialises concurrent runners.
- Each file runs in its own transaction and is recorded in
  `schema_migrations(filename, applied_at)`.
- `migrate` is a one-shot Compose service that must finish before `app1`,
  `app2` and `worker` start.

Current migrations:

| File | Contents |
| --- | --- |
| `001_create_urls.sql` | `urls`, unique code index, expiry index, `outbox`, `click_analytics` |
| `002_production_hardening.sql` | Click counters, outbox claims, `click_breakdown`, dashboard/search/analytics indexes, `pg_trgm` |
| `003_accounts.sql` | `users`, `oauth_accounts`, `sessions`, `auth_tokens`, `urls.user_id`, owner indexes |

## Backup and recovery

`scripts/backup-db.sh` uses `pg_dump` inside the PostgreSQL container and writes
a compressed SQL file. Restore with `psql` against an empty database, then run
the migrate job. Redis is treated as disposable: losing it costs cache warmth,
rate-limit counters and unprocessed Stream events, not authoritative link data.
See [06 — Deployment](06-deployment-operations.md) for the exact commands.
