#!/usr/bin/env bash
# Django's test suite: download a pinned CPython build (the same file on every runner, whatever the
# image ships) and the pinned Django source, as a job's checkout and setup steps would.
set -eu
set -o pipefail

here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=../../bench/lib.sh
. "$here/../../bench/lib.sh"

PYTHON_VERSION="3.12.16"
PBS_RELEASE="20261215"
PYTHON_SHA256_X64="482ab7e324d42b0701f9ae88a8a86e9591b84a9a89d69e91d760796474609aad"
PYTHON_SHA256_ARM64="377068f63325422b75679c9c1b3f9a73d5630ea545b289cfe4bc6b969dfd1c20"

dir=$(bench_dir)
mkdir -p "$dir"

ensure_cmd curl curl
if [ ! -e /etc/ssl/certs/ca-certificates.crt ]; then
  ensure_cmd update-ca-certificates ca-certificates
fi

case "$(uname -m)" in
  x86_64)
    py_arch="x86_64"
    py_sha="$PYTHON_SHA256_X64"
    ;;
  aarch64 | arm64)
    py_arch="aarch64"
    py_sha="$PYTHON_SHA256_ARM64"
    ;;
  *)
    echo "unsupported architecture: $(uname -m)" >&2
    exit 1
    ;;
esac

tarball="cpython-${PYTHON_VERSION}+${PBS_RELEASE}-${py_arch}-unknown-linux-gnu-install_only_stripped.tar.gz"
curl --proto '=https' --tlsv1.2 -fsSL \
  "https://github.com/astral-sh/python-build-standalone/releases/download/${PBS_RELEASE}/${tarball}" -o "$dir/$tarball"
echo "${py_sha}  $dir/$tarball" | sha256sum -c - >/dev/null
rm -rf "$dir/python"
mkdir -p "$dir/python"
tar -xzf "$dir/$tarball" -C "$dir/python" --strip-components=1
rm -f "$dir/$tarball"

DJANGO_TAG="6.1.4"
DJANGO_COMMIT="839abf0081a919cce3b73c11830df1a3482f2443"
rm -rf "$dir/django"
git clone -q --depth 1 -b "$DJANGO_TAG" https://github.com/django/django "$dir/django"
test "$(git -C "$dir/django" rev-parse HEAD)" = "$DJANGO_COMMIT"

# work.sh sources this file to find python.
cat >"$dir/python-env.sh" <<ENVEOF
export PATH="$dir/python/bin:\$PATH"
ENVEOF

echo "setup done: $("$dir/python/bin/python3" --version), django $DJANGO_TAG"
