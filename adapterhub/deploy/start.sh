#!/usr/bin/env bash
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
export ADAPTERHUB_DATA_DIR="${ADAPTERHUB_DATA_DIR:-$ROOT/data}"
export ADAPTERHUB_WEB_DIR="${ADAPTERHUB_WEB_DIR:-$ROOT/dist}"
export ADAPTERHUB_HOST="${ADAPTERHUB_HOST:-127.0.0.1}"
export ADAPTERHUB_PORT="${ADAPTERHUB_PORT:-8790}"

exec node "$ROOT/server/index.js"
