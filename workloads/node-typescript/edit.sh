#!/usr/bin/env bash
# Re-push scenario only, after setup.sh and before work.sh: the one-line edit.
# Appends a comment line, derived only from the edit id, to a core source file, so
# every arm of a slot builds the same changed commit. Usage: edit.sh <editId>
set -eu
set -o pipefail

here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=../../bench/lib.sh
. "$here/../../bench/lib.sh"

edit_id=${1:-}
printf '%s' "$edit_id" | grep -Eq '^[a-z0-9][a-z0-9-]{0,62}$' || { echo "bad edit id" >&2; exit 1; }

src="$(bench_dir)/typescript"
target="src/compiler/utilities.ts"
[ -d "$src/.git" ] || { echo "no TypeScript checkout (run setup.sh first)" >&2; exit 1; }
[ -f "$src/$target" ] || { echo "$target is missing from the checkout" >&2; exit 1; }
if [ -n "$(git -C "$src" status --porcelain)" ]; then
  echo "the checkout is not clean; the edit must be the only change" >&2
  exit 1
fi

printf '// repush edit %s\n' "$edit_id" >>"$src/$target"
changed=$(git -C "$src" diff --numstat)
[ "$changed" = "$(printf '1\t0\t%s' "$target")" ] || { echo "the edit is not exactly one added line" >&2; exit 1; }
echo "edit applied: one line added to $target"
