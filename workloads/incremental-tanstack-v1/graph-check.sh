#!/usr/bin/env bash
# Incremental-v1, tanstack: Check the runtime dependency graph of the declared scope against the frozen fixture graph.
# Usage: graph-check.sh <seedA|coldB|warmB> [options]
set -eu
set -o pipefail

here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=../../bench/lib.sh
. "$here/../../bench/lib.sh"
# shellcheck source=../../bench/incremental-lib.sh
. "$here/../../bench/incremental-lib.sh"

dir=$(bench_dir)
# shellcheck disable=SC1091
. "$dir/node-env.sh"
inc_run "$here" graph-check "$@"
