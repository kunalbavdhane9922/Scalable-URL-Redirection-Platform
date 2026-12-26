-- Emits the short codes that belong to k6 suite data, one per line.
-- Used by cleanup-test-data.sh to purge their Redis cache keys.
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
