#!/usr/bin/env bash
# The compared part: a full release build of ripgrep from an empty target directory through sccache, so a warm run
# gets its crates from the compiler cache. The sccache statistics are the evidence of where the hits came from:
# a `webdav` cache location is the sandbox's remote store (Depot Cache), a `Local disk` one the restored directory.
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
cargo build --release --locked --offline --bin rg
./target/release/rg --version
sccache --show-stats
