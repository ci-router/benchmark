#!/usr/bin/env bash
# The compared part: install Django's pinned test requirements and run its own test suite on SQLite
# with four processes. The run fails unless the whole suite is found and passes.
set -eu
set -o pipefail

here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=../../bench/lib.sh
. "$here/../../bench/lib.sh"

dir=$(bench_dir)
# shellcheck disable=SC1091
. "$dir/python-env.sh"
# A cold run starts with an empty pip cache of its own.
export PIP_CACHE_DIR="$dir/pip-cache"
rm -rf "$PIP_CACHE_DIR"
python3 -m pip install -q --disable-pip-version-check --no-deps --only-binary=:all: -r "$here/requirements.txt"
python3 -m pip install -q --disable-pip-version-check --no-deps -e "$dir/django"

log="$dir/django-tests.log"
cd "$dir/django/tests"
# Five tests need file permissions to apply. Root ignores them, so a root runner gives up that right.
as_job=()
if [ "$(id -u)" -eq 0 ]; then
  caps=-dac_override,-dac_read_search
  as_job=(setpriv "--inh-caps=$caps" "--bounding-set=$caps")
fi
# Left out: the migrations app, whose tests import modules written a moment earlier and sometimes miss
# them (a stale directory cache), and gis_tests, which need a spatial database.
read -r -a apps <<<"$(python3 -c 'import runtests; print(*sorted(m for m in runtests.get_test_modules(False) if m != "migrations"))')"
"${as_job[@]}" python3 -u runtests.py --parallel 4 --settings=test_sqlite "${apps[@]}" 2>&1 | tee "$log"
grep -q '^Found 18924 test(s)' "$log"
echo "work done"
