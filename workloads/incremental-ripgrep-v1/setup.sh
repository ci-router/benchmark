#!/usr/bin/env bash
# Incremental-v1, ripgrep: install the pinned toolchain and cargo-nextest, fetch the exact A and B commits into a clean
# checkout (A for seedA, B for coldB and warmB), check the tree and lock identity, and download the locked
# dependencies. The same for every arm. Usage: setup.sh <seedA|coldB|warmB>
set -eu
set -o pipefail

here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
# shellcheck source=../../bench/lib.sh
. "$root/bench/lib.sh"
# shellcheck source=../../bench/incremental-lib.sh
. "$root/bench/incremental-lib.sh"

arm=$(inc_arm "${1:-}")
fixture="$here/fixture.json"
field() { node "$root/bench/incremental.mjs" fixture-field --fixture "$fixture" --field "$1"; }

dir=$(bench_dir)
inc_guard_path "$arm" "$dir" "$dir/$(inc_checkout_name "$fixture")"
mkdir -p "$dir"

ensure_cmd curl curl
ensure_cmd git git
ensure_cmd cc build-essential
ensure_cmd node nodejs
if [ ! -e /etc/ssl/certs/ca-certificates.crt ]; then
  ensure_cmd update-ca-certificates ca-certificates
fi

case "$(uname -m)" in
  x86_64)
    rustup_arch="x86_64"
    sha_key="x64"
    ;;
  aarch64 | arm64)
    rustup_arch="aarch64"
    sha_key="arm64"
    ;;
  *)
    echo "unsupported architecture: $(uname -m)" >&2
    exit 1
    ;;
esac
rust=$(field tools.rust)
rustup_version=$(field tools.rustup)
nextest=$(field tools.cargoNextest)

export RUSTUP_HOME="$dir/rustup"
export CARGO_HOME="$dir/cargo"
if [ ! -x "$dir/cargo/bin/cargo" ] || ! "$dir/cargo/bin/rustc" --version | grep -q "^rustc $rust "; then
  curl --proto '=https' --tlsv1.2 -fsSL \
    "https://static.rust-lang.org/rustup/archive/${rustup_version}/${rustup_arch}-unknown-linux-gnu/rustup-init" \
    -o "$dir/rustup-init"
  echo "$(field "tools.rustupSha256.$sha_key")  $dir/rustup-init" | sha256sum -c - >/dev/null
  chmod +x "$dir/rustup-init"
  "$dir/rustup-init" -y --no-modify-path --profile minimal --default-toolchain "$rust"
fi

if [ ! -x "$dir/cargo/bin/cargo-nextest" ] || ! "$dir/cargo/bin/cargo-nextest" nextest --version | grep -q "cargo-nextest $nextest "; then
  tarball="cargo-nextest-${nextest}-${rustup_arch}-unknown-linux-gnu.tar.gz"
  curl --proto '=https' --tlsv1.2 -fsSL \
    "https://github.com/nextest-rs/nextest/releases/download/cargo-nextest-${nextest}/${tarball}" -o "$dir/$tarball"
  echo "$(field "tools.cargoNextestSha256.$sha_key")  $dir/$tarball" | sha256sum -c - >/dev/null
  tar -xzf "$dir/$tarball" -C "$dir/cargo/bin"
  rm -f "$dir/$tarball"
fi

inc_write_env "$dir/rust-env.sh" "$dir/cargo/bin" RUSTUP_HOME="$dir/rustup" CARGO_HOME="$dir/cargo" CARGO_TERM_COLOR=never

inc_install_harness "$here" "$dir"
inc_checkout "$fixture" "$root" "$arm" "$dir/$(field checkout)" "$(inc_out "$arm")"

# shellcheck disable=SC1091
. "$dir/rust-env.sh"
cd "$dir/ripgrep"
cargo fetch --locked
echo "setup done ($arm): $(rustc --version), $(cargo nextest --version | head -1), ripgrep at $(git rev-parse HEAD)"
