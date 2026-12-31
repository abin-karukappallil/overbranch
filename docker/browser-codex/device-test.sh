#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")/../.."
PYTHONPATH=backend:docker/browser-codex backend/.venv/bin/python -m uvicorn relay_fixture:app --port 43128 --host 127.0.0.1 &
pid=$!
trap 'kill "$pid" 2>/dev/null || true' EXIT
sleep 3
kill -0 "$pid"
DEVICE_TEST=1 node docker/browser-codex/browser.mjs
