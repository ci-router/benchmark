#!/usr/bin/env bash
# Re-push scenario only: the same one-line edit as node-typescript.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
exec bash "$here/../node-typescript/edit.sh" "$@"
