#!/usr/bin/env bash
# Incremental-v1, tanstack: Run the timed work of the arm: build, tests and the recorded phase artifact. coldB and warmB run byte-identical commands.
# Usage: build-test.sh <seedA|coldB|warmB> [options]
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
inc_run "$here" build-test "$@"
