# shellcheck shell=bash
# Shared shell helpers of the incremental-v1 fixtures. Sourced, not executed; callers set `set -eu` and `set -o pipefail`.
# An arm is the phase of the three-job slot: seedA builds and tests the full declared scope at commit A, coldB and
# warmB run the affected policy at commit B. coldB and warmB execute byte-identical commands.

inc_arm() {
  case "${1:-}" in
    seedA | coldB | warmB) printf '%s\n' "$1" ;;
    *) echo "arm must be seedA, coldB or warmB" >&2; return 2 ;;
  esac
}

# Where the per-phase artifact and its inputs are written. Outside the checkout and outside the cache paths.
inc_out() {
  printf '%s\n' "${INC_OUT:-$(bench_dir)/incremental-out/$1}"
}

# Fetch the exact A and B commits into a clean checkout at <dir> and check out A (seedA) or B (coldB, warmB).
# Usage: inc_checkout <fixture.json> <repo-root> <arm> <dir>
# The checkout keeps A as the parent of B, so Nx can compute the affected projects from the two real commits.
inc_checkout() {
  fixture=$1
  root=$2
  arm=$3
  src=$4
  repo=$(node "$root/bench/incremental.mjs" fixture-field --fixture "$fixture" --field repository)
  a=$(node "$root/bench/incremental.mjs" fixture-field --fixture "$fixture" --field a.commit)
  b=$(node "$root/bench/incremental.mjs" fixture-field --fixture "$fixture" --field b.commit)
  mkdir -p "$src"
  find "$src" -mindepth 1 -maxdepth 1 ! -name target ! -name node_modules ! -name .nx -exec rm -rf {} +
  git -C "$src" init -q
  git -C "$src" remote add origin "$repo"
  git -C "$src" fetch -q --depth 2 origin "$b"
  git -C "$src" cat-file -e "$a^{commit}"
  if [ "$arm" = seedA ]; then
    git -C "$src" checkout -q -f --detach "$a"
  else
    git -C "$src" checkout -q -f --detach "$b"
  fi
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
