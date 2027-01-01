#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")/../.."
DEVICE_TEST=1 node docker/browser-codex/browser.mjs
