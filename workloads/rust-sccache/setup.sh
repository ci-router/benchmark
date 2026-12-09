#!/usr/bin/env bash
# Rust release build of ripgrep through sccache (SYL-778, Depot Cache proof): install the pinned toolchain and the
# pinned sccache, fetch the exact commit and download the locked dependencies. Nothing here is timed as "work".
set -eu
set -o pipefail

here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=../../bench/lib.sh
. "$here/../../bench/lib.sh"

RUST_TOOLCHAIN="1.98.0"
RUSTUP_VERSION="1.29.3"
RUSTUP_SHA256_X64="b1c8cb14e30889e7e2999e6b69e62d9e9b9ffc0f4df8180564d306d9680e6c55"
RUSTUP_SHA256_ARM64="9f608c142e0e38a78957d0661ba1dfaf0b6fb37184cfaa4b9a0aa57af6184282"
SCCACHE_VERSION="v0.21.0"
SCCACHE_SHA256_X64="178e37c0b0d48f8f95f72b6ea9e1f2c1327be93822dc98de36d25c851dc65c80"
SCCACHE_SHA256_ARM64="3665b29aa28a6bf40eb13cbc559a0597822d3cf6c868015de1dacd8372266918"
RG_REPO="https://github.com/BurntSushi/ripgrep.git"
RG_TAG="15.2.0"
RG_COMMIT="e89fff89ac9af12e8d4ce9d5fd07beb408ca730f"

dir=$(bench_dir)
mkdir -p "$dir"

ensure_cmd curl curl
ensure_cmd git git
ensure_cmd cc build-essential
if [ ! -e /etc/ssl/certs/ca-certificates.crt ]; then
  ensure_cmd update-ca-certificates ca-certificates
fi

export RUSTUP_HOME="$dir/rustup"
export CARGO_HOME="$dir/cargo"
case "$(uname -m)" in
  x86_64)
    rustup_arch="x86_64"
    rustup_sha="$RUSTUP_SHA256_X64"
    sccache_sha="$SCCACHE_SHA256_X64"
    ;;
  aarch64 | arm64)
    rustup_arch="aarch64"
    rustup_sha="$RUSTUP_SHA256_ARM64"
    sccache_sha="$SCCACHE_SHA256_ARM64"
    ;;
  *)
    echo "unsupported architecture: $(uname -m)" >&2
    exit 1
    ;;
esac
curl --proto '=https' --tlsv1.2 -fsSL \
  "https://static.rust-lang.org/rustup/archive/${RUSTUP_VERSION}/${rustup_arch}-unknown-linux-gnu/rustup-init" \
  -o "$dir/rustup-init"
echo "${rustup_sha}  $dir/rustup-init" | sha256sum -c - >/dev/null
chmod +x "$dir/rustup-init"
"$dir/rustup-init" -y --no-modify-path --profile minimal --default-toolchain "$RUST_TOOLCHAIN"

sccache_tar="sccache-${SCCACHE_VERSION}-${rustup_arch}-unknown-linux-musl.tar.gz"
curl --proto '=https' --tlsv1.2 -fsSL \
  "https://github.com/mozilla/sccache/releases/download/${SCCACHE_VERSION}/${sccache_tar}" \
  -o "$dir/$sccache_tar"
echo "${sccache_sha}  $dir/$sccache_tar" | sha256sum -c - >/dev/null
mkdir -p "$dir/bin"
tar -xzf "$dir/$sccache_tar" -C "$dir/bin" --strip-components=1 "${sccache_tar%.tar.gz}/sccache"

# work.sh and prime.sh source this file. sccache uses the remote store a Depot sandbox configures
# (SCCACHE_WEBDAV_ENDPOINT), else a local directory that the cache step saves and restores.
cat >"$dir/rust-env.sh" <<ENVEOF
export RUSTUP_HOME="$dir/rustup"
export CARGO_HOME="$dir/cargo"
export PATH="$dir/bin:$dir/cargo/bin:\$PATH"
export RUSTC_WRAPPER="$dir/bin/sccache"
export SCCACHE_DIR="$dir/sccache"
ENVEOF

src="$dir/ripgrep"
mkdir -p "$src"
find "$src" -mindepth 1 -maxdepth 1 ! -name target -exec rm -rf {} +
git -C "$src" init -q
git -C "$src" remote add origin "$RG_REPO"
git -C "$src" fetch -q --depth 1 origin "$RG_COMMIT"
git -C "$src" checkout -q --detach FETCH_HEAD
head=$(git -C "$src" rev-parse HEAD)
if [ "$head" != "$RG_COMMIT" ]; then
  echo "ripgrep checkout is $head, expected $RG_COMMIT (tag $RG_TAG)" >&2
  exit 1
fi

# shellcheck disable=SC1091
. "$dir/rust-env.sh"
cd "$src"
cargo fetch --locked
echo "setup done: rustc $(rustc --version), sccache $(sccache --version), ripgrep $RG_TAG at $head"
