#!/usr/bin/env bash
# Incremental-v1, ripgrep: Select what the arm runs: the whole declared scope (seedA) or the affected subset of it (coldB, warmB), held to the frozen expectation.
# Usage: select.sh <seedA|coldB|warmB> [options]
set -eu
set -o pipefail

here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=../../bench/lib.sh
. "$here/../../bench/lib.sh"
# shellcheck source=../../bench/incremental-lib.sh
. "$here/../../bench/incremental-lib.sh"

dir=$(bench_dir)
# shellcheck disable=SC1091
. "$dir/rust-env.sh"
inc_run "$here" select "$@"
