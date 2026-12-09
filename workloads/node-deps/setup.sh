#!/usr/bin/env bash
# Re-push scenario only: the same pinned Node, TypeScript checkout and `npm ci` as node-typescript.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
exec bash "$here/../node-typescript/setup.sh" "$@"
