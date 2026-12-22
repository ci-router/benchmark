#!/usr/bin/env bash
# The compared part: install the pinned scientific packages, import them and run one small compute.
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
python3 -m pip install --disable-pip-version-check --no-deps --only-binary=:all: -r "$here/requirements.txt"
python3 -c "import numpy,pandas,scipy,sklearn,matplotlib; import numpy as np; print(np.linalg.svd(np.random.rand(800,800))[1][0])"
