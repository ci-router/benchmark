#!/usr/bin/env bash
# Incremental-v1, ripgrep: Run the always-executed probe against the built output and write the final phase artifact. Optional: --artifacts <built output of another phase> --expect <A|B>.
# Usage: verify.sh <seedA|coldB|warmB> [options]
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
inc_run "$here" verify "$@"
