#!/usr/bin/env bash
# Incremental-v1, TanStack Query: install the pinned Node and pnpm, fetch the exact A and B commits into a clean
# checkout (A for seedA, B for coldB and warmB), check the tree and lock identity, and install the locked
# dependencies of the four declared library projects. The same for every arm. Usage: setup.sh <seedA|coldB|warmB>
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

dir=$(bench_dir)
mkdir -p "$dir"

ensure_cmd curl curl
ensure_cmd git git
ensure_cmd node nodejs
if [ ! -e /etc/ssl/certs/ca-certificates.crt ]; then
  ensure_cmd update-ca-certificates ca-certificates
fi

case "$(uname -m)" in
  x86_64) node_arch="x64" ;;
  aarch64 | arm64) node_arch="arm64" ;;
  *)
    echo "unsupported architecture: $(uname -m)" >&2
    exit 1
    ;;
esac

# The fixture file is read with the Node the job already has; the pinned Node replaces it once installed.
field() { node "$root/bench/incremental.mjs" fixture-field --fixture "$fixture" --field "$1"; }
node_version=$(field tools.node)
pnpm_version=$(field tools.pnpm)
node_sha=$(field "tools.nodeSha256.$node_arch")

if [ ! -x "$dir/node/bin/node" ] || [ "$("$dir/node/bin/node" --version)" != "v$node_version" ]; then
  tarball="node-v${node_version}-linux-${node_arch}.tar.gz"
  curl --proto '=https' --tlsv1.2 -fsSL "https://nodejs.org/dist/v${node_version}/${tarball}" -o "$dir/$tarball"
  echo "${node_sha}  $dir/$tarball" | sha256sum -c - >/dev/null
  rm -rf "$dir/node"
  mkdir -p "$dir/node"
  tar -xzf "$dir/$tarball" -C "$dir/node" --strip-components=1
  rm -f "$dir/$tarball"
fi

cat >"$dir/node-env.sh" <<ENVEOF
export PATH="$dir/node/bin:\$PATH"
export COREPACK_HOME="$dir/corepack"
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
export CI=true
export NX_DAEMON=false
export NX_NO_CLOUD=true
export NX_CLOUD_NO_TIMEOUTS=false
export NX_TUI=false
export NO_COLOR=1
export PNPM_HOME="$dir/pnpm-home"
export npm_config_store_dir="$dir/pnpm-store"
ENVEOF
# shellcheck disable=SC1091
. "$dir/node-env.sh"
corepack enable --install-directory "$dir/node/bin" pnpm
corepack prepare "pnpm@${pnpm_version}" --activate

inc_install_harness "$here" "$dir"
inc_checkout "$fixture" "$root" "$arm" "$dir/$(field checkout)"

cd "$dir/$(field checkout)"
projects=$(node "$root/bench/incremental.mjs" scope-filters --fixture "$fixture")
# shellcheck disable=SC2086
pnpm install --frozen-lockfile --filter . $projects
echo "setup done ($arm): node $(node --version), pnpm $(pnpm --version), TanStack Query at $(git rev-parse HEAD)"
