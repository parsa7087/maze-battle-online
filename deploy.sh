#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
command -v node >/dev/null 2>&1 || { echo "Node.js 20+ is required." >&2; exit 1; }
npm install
npx wrangler login
npm run check
npm run deploy
