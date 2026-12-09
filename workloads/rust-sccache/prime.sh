#!/usr/bin/env bash
# Warm mode only, after setup.sh in the priming job: build once through sccache so the compiler cache holds every
# crate the measured job compiles. Not timed or scored.
set -eu
set -o pipefail

here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=../../bench/lib.sh
. "$here/../../bench/lib.sh"

dir=$(bench_dir)
# shellcheck disable=SC1091
. "$dir/rust-env.sh"
cd "$dir/ripgrep"
rm -rf target
sccache --zero-stats >/dev/null
cargo build --release --locked --bin rg
sccache --show-stats
