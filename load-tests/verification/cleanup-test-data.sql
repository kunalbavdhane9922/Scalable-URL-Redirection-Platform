-- Removes links, analytics, lifecycle events, accounts, and sessions created
-- by the k6 load/verification suites. Scoped to test-owned rows only:
--   * k6/rlcheck/workertest aliases
--   * the example.com paths the suite generates
--   * accounts matching k6-%@example.test
-- Run with: docker compose exec -T postgres sh -c \
--   'PGPASSWORD="$POSTGRES_PASSWORD" psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -f -' \
--   < load-tests/verification/cleanup-test-data.sql
BEGIN;

CREATE TEMP TABLE test_codes ON COMMIT DROP AS
SELECT short_code
FROM urls
WHERE short_code LIKE 'k6%'
   OR short_code LIKE 'rlcheck%'
   OR short_code LIKE 'workertest%'
   OR original_url LIKE 'https://example.com/k6/%'
   OR original_url LIKE 'https://example.com/k6-precheck'
   OR original_url LIKE 'https://example.com/hot/%'
   OR original_url LIKE 'https://example.com/cold/%'
   OR original_url LIKE 'https://example.com/rate-limit/%'
   OR original_url LIKE 'https://example.com/worker-test/%'
   OR original_url = 'https://example.com/sanity'
   OR user_id IN (SELECT id FROM users WHERE email LIKE 'k6-%@example.test');

\echo '--- scoped rows before deletion ---'
SELECT 'test_urls' AS item, count(*) AS n FROM test_codes
UNION ALL SELECT 'outbox_events', count(*) FROM outbox WHERE payload->>'shortCode' IN (SELECT short_code FROM test_codes)
UNION ALL SELECT 'click_analytics', count(*) FROM click_analytics WHERE short_code IN (SELECT short_code FROM test_codes)
UNION ALL SELECT 'click_breakdown', count(*) FROM click_breakdown WHERE short_code IN (SELECT short_code FROM test_codes)
UNION ALL SELECT 'test_users', count(*) FROM users WHERE email LIKE 'k6-%@example.test';

DELETE FROM outbox WHERE payload->>'shortCode' IN (SELECT short_code FROM test_codes);
DELETE FROM click_breakdown WHERE short_code IN (SELECT short_code FROM test_codes);
DELETE FROM click_analytics WHERE short_code IN (SELECT short_code FROM test_codes);
DELETE FROM urls WHERE short_code IN (SELECT short_code FROM test_codes);
DELETE FROM users WHERE email LIKE 'k6-%@example.test';

\echo '--- remaining counts after deletion ---'
SELECT 'urls' AS item, count(*) AS n FROM urls
UNION ALL SELECT 'click_analytics', count(*) FROM click_analytics
UNION ALL SELECT 'click_breakdown', count(*) FROM click_breakdown
UNION ALL SELECT 'outbox', count(*) FROM outbox
UNION ALL SELECT 'users', count(*) FROM users
UNION ALL SELECT 'sessions', count(*) FROM sessions
UNION ALL SELECT 'auth_tokens', count(*) FROM auth_tokens
UNION ALL SELECT 'oauth_accounts', count(*) FROM oauth_accounts;

COMMIT;
