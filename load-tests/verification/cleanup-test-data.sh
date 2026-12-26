#!/usr/bin/env bash
# Removes k6 suite data from PostgreSQL and Redis. Run from the repo root.
# Scoped by aliases, generated example.com paths, and k6-* accounts only.
set -euo pipefail
cd "$(dirname "$0")/../.."

mkdir -p load-tests/results
CODES=load-tests/results/cleanup-test-codes.txt

echo "=== Whole-database counts before cleanup ==="
docker compose exec -T postgres sh -c \
  'PGPASSWORD="$POSTGRES_PASSWORD" psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "select '"'"'urls'"'"', count(*) from urls union all select '"'"'users'"'"', count(*) from users union all select '"'"'sessions'"'"', count(*) from sessions union all select '"'"'click_analytics'"'"', count(*) from click_analytics union all select '"'"'click_breakdown'"'"', count(*) from click_breakdown union all select '"'"'outbox'"'"', count(*) from outbox;"'

docker compose exec -T postgres sh -c \
  'PGPASSWORD="$POSTGRES_PASSWORD" psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At -f -' \
  < load-tests/verification/dump-test-codes.sql > "$CODES"
echo "Test codes to purge from cache: $(wc -l < "$CODES")"

echo "=== PostgreSQL cleanup ==="
docker compose exec -T postgres sh -c \
  'PGPASSWORD="$POSTGRES_PASSWORD" psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -f -' \
  < load-tests/verification/cleanup-test-data.sql

echo "=== Redis cache cleanup ==="
if [ -s "$CODES" ]; then
  while IFS= read -r code; do
    printf 'DEL url:%s url:neg:%s url:gone:%s\n' "$code" "$code" "$code"
  done < "$CODES" | docker compose exec -T redis sh -c \
    'redis-cli -a "$REDIS_PASSWORD" --no-auth-warning --pipe'
fi

# Negative/gone markers for random miss codes and deleted links are ephemeral
# cache state; clearing them cannot affect stored data.
docker compose exec -T redis sh -c \
  'for p in "url:neg:*" "url:gone:*"; do redis-cli -a "$REDIS_PASSWORD" --no-auth-warning --scan --pattern "$p" | while read k; do redis-cli -a "$REDIS_PASSWORD" --no-auth-warning DEL "$k" >/dev/null; done; done; redis-cli -a "$REDIS_PASSWORD" --no-auth-warning --scan --pattern "fastify-rate-limit-*" | while read k; do redis-cli -a "$REDIS_PASSWORD" --no-auth-warning DEL "$k" >/dev/null; done'

echo "=== Trim consumed stream history ==="
LAG=$(docker compose exec -T redis sh -c \
  'redis-cli -a "$REDIS_PASSWORD" --no-auth-warning XINFO GROUPS url_shortener:events | paste - -' \
  | awk '$1=="lag"{print $2}' | tr -d '\r')
if [ "$LAG" = "0" ]; then
  docker compose exec -T redis sh -c \
    'redis-cli -a "$REDIS_PASSWORD" --no-auth-warning XTRIM url_shortener:events MAXLEN 1000; redis-cli -a "$REDIS_PASSWORD" --no-auth-warning XLEN url_shortener:events; redis-cli -a "$REDIS_PASSWORD" --no-auth-warning MEMORY USAGE url_shortener:events; redis-cli -a "$REDIS_PASSWORD" --no-auth-warning DBSIZE'
else
  echo "Skipped trim: consumer lag is $LAG (worker has not drained)."
fi

echo "=== Done ==="
