#!/bin/sh
# Runs the end-to-end test against a throwaway Postgres that is removed afterwards.
set -eu
cd "$(dirname "$0")/.."

IMAGE="${TEST_POSTGRES_IMAGE:-pgvector/pgvector:pg17}"
PORT="${TEST_POSTGRES_PORT:-3979}"
NAME="rowseek-test-$$"
export SEARCH_DB_PASSWORD="test-only"

trap 'docker rm -f "$NAME" >/dev/null 2>&1' EXIT INT TERM
docker run -d --name "$NAME" -p "127.0.0.1:$PORT:5432" \
  --tmpfs /var/lib/postgresql \
  -e PGDATA=/var/lib/postgresql/test \
  -e POSTGRES_PASSWORD=test-only -e SEARCH_DB_PASSWORD \
  -v "$PWD/examples/quickstart/init.sql:/docker-entrypoint-initdb.d/init.sql:ro" \
  "$IMAGE" >/dev/null

tries=0
until docker exec "$NAME" pg_isready -q -h 127.0.0.1 -U postgres; do
  tries=$((tries + 1))
  [ "$tries" -lt 60 ] || { docker logs "$NAME"; exit 1; }
  sleep 1
done

TEST_POSTGRES_PORT="$PORT" bun test server/test "$@"
