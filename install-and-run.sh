#!/usr/bin/env bash
# One-step install + launch for Linux / macOS.
set -e
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then echo "Node.js 20.11+ is required: https://nodejs.org"; exit 1; fi
if [ ! -d node_modules ]; then echo "Installing dependencies (first run only, needs internet)…"; npm install; fi
node scripts/doctor.mjs || exit 1
exec npm start
