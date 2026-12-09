#!/usr/bin/env bash
# Re-push scenario only: a short, deterministic check that the installed dependencies are usable, so the
# job time is dominated by what a dependency cache changes (restore and install) and not by a build.
# Not a scored workload: workloads/node-deps/repush-only keeps it out of every benchmark listing.
set -eu
set -o pipefail

here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=../../bench/lib.sh
. "$here/../../bench/lib.sh"

dir=$(bench_dir)
# shellcheck disable=SC1091
. "$dir/node-env.sh"
cd "$dir/typescript"
# The installed tree matches the lockfile, a package with a native binary loads, and the task runner starts.
npm ls --depth=0 >/dev/null
node -e "const esbuild = require('esbuild'); console.log('esbuild', esbuild.version)"
npx --no-install hereby --version
