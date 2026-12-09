#!/usr/bin/env bash
# Per-step timings of a re-push job, recorded by the job itself.
#   repush-timing.sh mark <start|end> <label>   bracket a step that is not a shell command (an action)
#   repush-timing.sh run <label> -- <command>   time a command, keep its exit status
#   repush-timing.sh json                       print the timings as one JSON object
# Labels: restore, setup, edit, work, save. A step with no start and end is null, never 0.
# Marks go to $REPUSH_OUT/marks.txt (default repush-out). The jobs API remains the primary
# source of step times; these marks are the artifact copy and the fallback.
set -eu
set -o pipefail

out=${REPUSH_OUT:-repush-out}
labels="restore setup edit work save"

now_ms() { date +%s%3N; }

valid_label() {
  case " $labels " in *" $1 "*) return 0 ;; esac
  echo "unknown label" >&2
  return 1
}

mark() {
  case "${1:-}" in start | end) ;; *) echo "mark needs start or end" >&2; exit 2 ;; esac
  valid_label "${2:-}" || exit 2
  mkdir -p "$out"
  printf '%s %s %s\n' "$2" "$1" "$(now_ms)" >>"$out/marks.txt"
}

run() {
  label=${1:-}
  valid_label "$label" || exit 2
  shift
  [ "${1:-}" = "--" ] || { echo "run needs -- before the command" >&2; exit 2; }
  shift
  [ "$#" -gt 0 ] || { echo "run needs a command" >&2; exit 2; }
  mark start "$label"
  status=0
  "$@" || status=$?
  mark end "$label"
  exit "$status"
}

json() {
  awk -v labels="$labels" '
    BEGIN { n = split(labels, L, " ") }
    { if ($2 == "start") start[$1] = $3; else if ($2 == "end" && ($1 in start)) { dur[$1] = ($3 - start[$1]) / 1000; have[$1] = 1 } }
    END {
      printf "{";
      for (i = 1; i <= n; i++) {
        l = L[i];
        printf "%s\"%sSeconds\":", (i > 1 ? "," : ""), l;
        if ((l in have) && dur[l] >= 0) printf "%.3f", dur[l]; else printf "null";
      }
      printf "}\n";
    }' "$out/marks.txt" 2>/dev/null || printf '{"restoreSeconds":null,"setupSeconds":null,"editSeconds":null,"workSeconds":null,"saveSeconds":null}\n'
}

case "${1:-}" in
  mark) shift; mark "$@" ;;
  run) shift; run "$@" ;;
  json) json ;;
  *) echo "usage: repush-timing.sh mark|run|json" >&2; exit 2 ;;
esac
