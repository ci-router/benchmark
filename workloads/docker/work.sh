#!/usr/bin/env bash
# The compared part: pull two images, build two, run one and query Postgres from a container.
set -eu
set -o pipefail

here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=../../bench/lib.sh
. "$here/../../bench/lib.sh"
# shellcheck source=images.sh
. "$here/images.sh"

ctx="$(bench_dir)/docker-context"
rm -rf "$ctx"
mkdir -p "$ctx"
cp "$here/requirements.txt" "$ctx/"
trap 'docker rm -f "$PG_CONTAINER" >/dev/null 2>&1 || true' EXIT

docker pull -q "$NODE_IMAGE"
docker pull -q "$PYTHON_IMAGE"

cat >"$ctx/Dockerfile.ubuntu" <<EOF
FROM $UBUNTU_IMAGE
RUN apt-get update && apt-get install -y --no-install-recommends curl git build-essential && rm -rf /var/lib/apt/lists/*
RUN echo ok
EOF
docker build -q -t bench-ubuntu -f "$ctx/Dockerfile.ubuntu" "$ctx"

cat >"$ctx/Dockerfile.python" <<EOF
FROM $PYTHON_IMAGE
COPY requirements.txt /tmp/requirements.txt
RUN pip install --no-cache-dir --no-deps -r /tmp/requirements.txt
EOF
docker buildx build -q --load -t bench-python -f "$ctx/Dockerfile.python" "$ctx"

docker run --rm bench-ubuntu true
docker run --rm --network host -e PGPASSWORD=bench "$POSTGRES_IMAGE" psql -h 127.0.0.1 -U postgres -c 'select 1' >/dev/null
echo "work done"
