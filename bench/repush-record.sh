#!/usr/bin/env bash
# In-job helpers of the re-push workflow. Every value comes from the environment the workflow
# sets from the dispatch inputs, is checked here again, and never printed.
#   repush-record.sh validate       refuse an identity the collector would not accept
#   repush-record.sh marker-write   prime: leave this slot's id in the cached directory
#   repush-record.sh probe          measure: bytes restored, is it this slot's marker, is the cache URL the router's
#   repush-record.sh finish         write $REPUSH_OUT/repush.json (identity, timings, cache proof)
set -eu
set -o pipefail

here=$(cd "$(dirname "$0")" && pwd)
out=${REPUSH_OUT:-repush-out}

our_backends="ci-router-geo-cache ci-router-sticky-volume ci-router-fork-warm ci-router-stopped-pool ci-router-snapshot-resume"
direct_backends="github-actions-cache depot-cache blacksmith-sticky-disk namespace-cache-volume"
cold_controls="volumes-repo-unlisted fork-flag-off pool-flag-off image-stock"

bad() {
  echo "bad $1" >&2
  exit 1
}

in_list() {
  case " $2 " in *" $1 "*) return 0 ;; esac
  return 1
}

validate() {
  case "${PHASE:-}" in prime | measure) ;; *) bad PHASE ;; esac
  case "${ARM:-}" in cold | warm) ;; *) bad ARM ;; esac
  case "${ARM_ORDER:-}" in [1-9] | [1-9][0-9]) ;; *) bad ARM_ORDER ;; esac
  [ "${ARM_ORDER:-0}" -le 20 ] || bad ARM_ORDER
  if [ "$ARM" = cold ]; then
    [ -z "${BACKEND:-}" ] || bad BACKEND
  else
    in_list "${BACKEND:-}" "$our_backends $direct_backends" || bad BACKEND
    if in_list "$BACKEND" "$direct_backends"; then [ "${COHORT:-}" = A1 ] || bad COHORT; fi
  fi
  if [ -n "${COLD_DISABLED_BY:-}" ]; then
    [ "$ARM" = cold ] || bad COLD_DISABLED_BY
    in_list "$COLD_DISABLED_BY" "$cold_controls" || bad COLD_DISABLED_BY
  fi
  printf '%s' "${SLOT_ID:-}" | grep -Eq '^[a-z0-9][a-z0-9-]{0,39}$' || bad SLOT_ID
  printf '%s' "${EDIT_ID:-}" | grep -Eq '^[a-z0-9][a-z0-9-]{0,62}$' || bad EDIT_ID
  printf '%s' "${COHORT:-}" | grep -Eq '^[A-Z][A-Z0-9]{0,3}$' || bad COHORT
  printf '%s' "${ROUTE:-}" | grep -Eq '^[a-z0-9][a-z0-9-]{0,62}$' || bad ROUTE
  case "${WORKLOAD:-}" in node-typescript | node-deps) ;; *) bad WORKLOAD ;; esac
}

first_cache_path() {
  GITHUB_OUTPUT='' bash "$here/cache-paths.sh" "$WORKLOAD" | head -n 1
}

marker_write() {
  validate
  dir=$(first_cache_path)
  mkdir -p "$dir"
  printf '%s\n' "$SLOT_ID" >"$dir/.repush-slot"
}

probe() {
  validate
  mkdir -p "$out"
  dir=$(first_cache_path)
  bytes=$(GITHUB_OUTPUT='' bash "$here/cache-size.sh" "$WORKLOAD" "$out/cache.json" | sed -n 's/.*"restoreBytes":\([0-9][0-9]*\).*/\1/p')
  bytes=${bytes:-0}
  match=false
  if [ -f "$dir/.repush-slot" ] && [ "$(cat "$dir/.repush-slot")" = "$SLOT_ID" ]; then match=true; fi
  # Whether the cache URL is the router's (its path has a /k/ segment). A boolean only: the URL and the keys
  # in it are never printed or written.
  ours=null
  case "${ACTIONS_CACHE_URL:-}" in
    '') ;;
    */k/*) ours=true ;;
    *) ours=false ;;
  esac
  printf '{"restoreBytes":%s,"markerMatch":%s,"cacheOurs":%s}\n' "$bytes" "$match" "$ours" >"$out/probe.json"
}

finish() {
  validate
  mkdir -p "$out"
  timings=$(REPUSH_OUT="$out" bash "$here/repush-timing.sh" json)
  hit=null
  case "${CACHE_HIT:-}" in true) hit=true ;; false) hit=false ;; esac
  bytes=null
  match=null
  ours=null
  if [ -f "$out/probe.json" ] && [ "$(wc -c <"$out/probe.json")" -lt 256 ]; then
    probe_re='^\{"restoreBytes":([0-9]+),"markerMatch":(true|false)(,"cacheOurs":(true|false|null))?\}$'
    b=$(sed -En "s/$probe_re/\\1/p" "$out/probe.json")
    m=$(sed -En "s/$probe_re/\\2/p" "$out/probe.json")
    o=$(sed -En "s/$probe_re/\\4/p" "$out/probe.json")
    if [ -n "$b" ] && [ -n "$m" ]; then
      bytes=$b
      match=$m
      [ -z "$o" ] || ours=$o
    fi
  fi
  backend=null
  key=null
  cold_by=null
  if [ "$ARM" = warm ]; then
    backend="\"$BACKEND\""
    case "$BACKEND" in
      ci-router-geo-cache | github-actions-cache | depot-cache) key="\"repush-$SLOT_ID-$BACKEND-$WORKLOAD\"" ;;
      blacksmith-sticky-disk) key="\"repush-$SLOT_ID-$WORKLOAD\"" ;;
    esac
  elif [ -n "${COLD_DISABLED_BY:-}" ]; then
    cold_by="\"$COLD_DISABLED_BY\""
  fi
  printf '{"schema":"repush-arm-v1","phase":"%s","cohort":"%s","slotId":"%s","arm":"%s","armOrder":%s,"backend":%s,"editId":"%s","route":"%s","workload":"%s","cacheKey":%s,"coldDisabledBy":%s,"timings":%s,"cache":{"hit":%s,"restoreBytes":%s,"markerMatch":%s,"ours":%s}}\n' \
    "$PHASE" "$COHORT" "$SLOT_ID" "$ARM" "$ARM_ORDER" "$backend" "$EDIT_ID" "$ROUTE" "$WORKLOAD" "$key" "$cold_by" "$timings" "$hit" "$bytes" "$match" "$ours" >"$out/repush.json"
}

case "${1:-}" in
  validate) validate ;;
  marker-write) marker_write ;;
  probe) probe ;;
  finish) finish ;;
  *) echo "usage: repush-record.sh validate|marker-write|probe|finish" >&2; exit 2 ;;
esac
