# shellcheck shell=bash
# Shared shell helpers of the incremental-v1 fixtures. Sourced, not executed; callers set `set -eu` and `set -o pipefail`.
# An arm is one phase of a slot: seedA builds and tests the full declared scope at commit A; coldB, warmB and automaticB
# run the affected policy at commit B with byte-identical commands. They differ only in what state exists beforehand:
# none (coldB), state placed from cache-paths.txt (warmB, transfer potential), or whatever the platform persists
# (automaticB, customer behaviour).

inc_arm() {
  case "${1:-}" in
    seedA | coldB | warmB | automaticB) printf '%s\n' "$1" ;;
    *) echo "arm must be seedA, coldB, warmB or automaticB" >&2; return 2 ;;
  esac
}

# Where the per-phase artifact and its inputs are written. Outside the checkout and outside the cache paths. Only phase.json
# may leave the machine; every other file here is local scratch (raw output, absolute paths).
inc_out() {
  printf '%s\n' "${INC_OUT:-$(bench_dir)/incremental-out/$1}"
}

# Refuse, before anything is created or changed, a bench directory or checkout an automaticB phase must not use: under a
# .cache directory, directly or through a symlink (the canonical path is checked). Plain shell, so it runs before any tool
# is installed. Usage: inc_guard_path <arm> <path>...
inc_guard_path() {
  arm=$1
  shift
  [ "$arm" = automaticB ] || return 0
  for p in "$@"; do
    for candidate in "$p" "$(realpath -m -- "$p")"; do
      case "/$candidate/" in
        */.cache/*)
          echo "an automaticB checkout must not live under a .cache directory, directly or through a symlink" >&2
          return 1
          ;;
      esac
    done
  done
}

# The checkout directory name a fixture declares, read without Node. Usage: inc_checkout_name <fixture.json>
inc_checkout_name() {
  sed -n 's/^ *"checkout": *"\([^"]*\)".*/\1/p' "$1"
}

# Git commands that write or read the working tree: the global and system config, the repository's own config, hooks,
# attributes and replace refs cannot change what bytes land in the tree. The pinned settings match GIT_ISOLATION_CONFIG in
# bench/incremental.mjs (a test keeps the two lists equal).
inc_git() {
  GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_NO_REPLACE_OBJECTS=1 git \
    -c core.autocrlf=false -c core.eol=lf -c core.safecrlf=false -c core.filemode=true -c core.symlinks=true \
    -c core.sparseCheckout=false -c core.fsmonitor=false -c core.untrackedCache=false \
    -c core.attributesFile=/dev/null -c core.hooksPath=/dev/null -c diff.ignoreSubmodules=none "$@"
}

# Put the checkout at the exact A (seedA) or B (coldB, warmB, automaticB) commit, in place. The directory may be empty,
# hold only restored cache and output state, or already be a checkout of A. What happens to what is there:
#   - tracked files whose content differs from the commit are rewritten; unchanged inputs keep their inode and time, and no
#     time is ever set by hand;
#   - the index, sparse-checkout and skip-worktree/assume-unchanged flags of a restored .git are discarded, so a tracked
#     edit cannot hide; its config and info/attributes are discarded too (autocrlf, filters, hooks), and git runs with the
#     global and system config off and line-ending, mode and hook settings pinned, so the bytes equal the blobs;
#   - every untracked file, ignored or not, EXCEPT the fixture's declared cache and output state (fixture.json "preserve")
#     is deleted and listed in checkout-clean.json, because an untracked .cargo/config or vitest.config.ts changes what
#     tracked code builds or tests. This includes an untracked directory standing where a tracked file belongs: it is
#     removed and the tracked file is written in its place;
#   - the result must equal the pinned tree, with no flags, no diff and nothing untracked outside the preserve list.
# Usage: inc_checkout <fixture.json> <repo-root> <arm> <dir> <out-dir>
# The checkout keeps A as the parent of B, so Nx can compute the affected projects from the two real commits.
inc_checkout() {
  fixture=$1
  root=$2
  arm=$3
  src=$4
  out=$5
  repo=$(node "$root/bench/incremental.mjs" fixture-field --fixture "$fixture" --field repository)
  a=$(node "$root/bench/incremental.mjs" fixture-field --fixture "$fixture" --field a.commit)
  b=$(node "$root/bench/incremental.mjs" fixture-field --fixture "$fixture" --field b.commit)
  mkdir -p "$src"
  rm -f "$src/.git/config" "$src/.git/info/attributes"
  git -C "$src" init -q
  if git -C "$src" remote get-url origin >/dev/null 2>&1; then
    git -C "$src" remote set-url origin "$repo"
  else
    git -C "$src" remote add origin "$repo"
  fi
  rm -f "$src/.git/info/sparse-checkout" "$src/.git/index"
  git -C "$src" fetch -q --depth 2 origin "$b"
  git -C "$src" cat-file -e "$a^{commit}"
  if [ "$arm" = seedA ]; then
    target=$a
  else
    target=$b
  fi
  inc_git -C "$src" reset -q --mixed "$target"
  inc_git -C "$src" update-index -q --refresh || true
  node "$root/bench/incremental.mjs" checkout-clean --fixture "$fixture" --repo "$src" --out "$out"
  inc_git -C "$src" checkout -q -- .
  inc_git -C "$src" checkout -q --detach "$target"
  node "$root/bench/incremental.mjs" verify-git --fixture "$fixture" --repo "$src" --arm "$arm"
}

# Copy the harness files (probe sources, nextest profile, Vitest recorder) to a stable directory outside the checkout,
# so a path that Nx hashes into a task never depends on where the repository was cloned.
# Usage: inc_install_harness <workload-dir> <bench-dir>
inc_install_harness() {
  rm -rf "$2/incremental-harness"
  mkdir -p "$2/incremental-harness"
  for item in probe nextest.toml vitest-recorder.mjs; do
    if [ -e "$1/$item" ]; then
      cp -R "$1/$item" "$2/incremental-harness/$item"
    fi
  done
}

# Run one phase step of a fixture through bench/incremental.mjs. Usage: inc_run <workload-dir> <command> <arm> [extra args]
inc_run() {
  workload=$1
  command=$2
  arm=$(inc_arm "$3")
  shift 3
  root=$(cd "$workload/../.." && pwd)
  dir=$(bench_dir)
  src="$dir/$(node "$root/bench/incremental.mjs" fixture-field --fixture "$workload/fixture.json" --field checkout)"
  exec node "$root/bench/incremental.mjs" "$command" --fixture "$workload/fixture.json" --arm "$arm" --src "$src" --out "$(inc_out "$arm")" --harness "$dir/incremental-harness" "$@"
}

# Write a sourceable environment file without ever letting a value be parsed as shell: every value goes through printf %q.
# Usage: inc_write_env <file> <path-prefix-dir|-> NAME=VALUE...
# A path prefix is put in front of the PATH of whoever sources the file.
inc_write_env() {
  file=$1
  prefix=$2
  shift 2
  : >"$file"
  if [ "$prefix" != "-" ]; then
    printf 'export PATH=%q:"$PATH"\n' "$prefix" >>"$file"
  fi
  for assignment in "$@"; do
    printf 'export %s=%q\n' "${assignment%%=*}" "${assignment#*=}" >>"$file"
  done
}
