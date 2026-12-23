#!/usr/bin/env bash
# The compared part: build Caddy's image from source (download modules, compile, run the project's
# tests in the build, assemble the final image), then start it and check that it answers.
set -eu
set -o pipefail

here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=../../bench/lib.sh
. "$here/../../bench/lib.sh"

src="$(bench_dir)/caddy"
name=bench-caddy
trap 'docker rm -f "$name" >/dev/null 2>&1 || true' EXIT

docker build --progress=plain -t "$name" -f "$here/Dockerfile" "$src"
docker run --rm "$name" version
docker rm -f "$name" >/dev/null 2>&1 || true
docker run -d --name "$name" -p 127.0.0.1:18080:8080 "$name" respond --listen :8080 bench-ok >/dev/null
for _ in $(seq 1 30); do
  if [ "$(curl -fsS --max-time 2 http://127.0.0.1:18080/ 2>/dev/null || true)" = bench-ok ]; then
    echo "work done"
    exit 0
  fi
  sleep 0.5
done
docker logs "$name" >&2
echo "the built image did not answer" >&2
exit 1
