#!/usr/bin/env bash
# Docker pull, build and run: check the runner's own Docker (never installed here) and start the
# Postgres service the work queries, as a job's `services:` block would before its first step.
set -eu
set -o pipefail

here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=../../bench/lib.sh
. "$here/../../bench/lib.sh"
# shellcheck source=images.sh
. "$here/images.sh"

docker version --format 'docker {{.Server.Version}}'
docker buildx version

docker pull -q "$POSTGRES_IMAGE"
docker rm -f "$PG_CONTAINER" >/dev/null 2>&1 || true
docker run -d --name "$PG_CONTAINER" -e POSTGRES_PASSWORD=bench -p 127.0.0.1:5432:5432 "$POSTGRES_IMAGE" >/dev/null
for _ in $(seq 1 60); do
  if docker exec "$PG_CONTAINER" pg_isready -q -h 127.0.0.1 -U postgres; then
    echo "setup done: postgres is ready"
    exit 0
  fi
  sleep 1
done
docker logs "$PG_CONTAINER" >&2
echo "postgres did not become ready" >&2
exit 1
