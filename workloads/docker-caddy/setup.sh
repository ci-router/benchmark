#!/usr/bin/env bash
# Docker image build: check the runner's own Docker (never installed here) and fetch the pinned
# Caddy source, as a job's checkout step would.
set -eu
set -o pipefail

here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=../../bench/lib.sh
. "$here/../../bench/lib.sh"

CADDY_TAG="v2.11.9"
CADDY_COMMIT="0d98caea58f794f88e709b1bef2880996a471bca"

docker version --format 'docker {{.Server.Version}}'
docker buildx version
ensure_cmd curl curl

src="$(bench_dir)/caddy"
rm -rf "$src"
mkdir -p "$(bench_dir)"
git clone -q --depth 1 -b "$CADDY_TAG" https://github.com/caddyserver/caddy "$src"
test "$(git -C "$src" rev-parse HEAD)" = "$CADDY_COMMIT"
echo "setup done: caddy $CADDY_TAG"
