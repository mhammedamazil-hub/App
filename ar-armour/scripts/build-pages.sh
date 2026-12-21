#!/usr/bin/env bash
# Build the static export used for GitHub Pages deployment under
# /<repo>/ar-armour/ (see .github/workflows/pages.yml in the repo root).
#
# Usage: scripts/build-pages.sh [basePath]     default: /App/ar-armour
# Output: out/  (copy/serve it under <basePath>/ on any static host)
#
# NEXT_STATIC_EXPORT=1 switches next.config.ts to `output: 'export'`.
# The /api/* route handlers are server-only (they proxy the optional local
# Python backend) and cannot exist in a static export, so they are stashed
# aside for the duration of the build and restored afterwards (also on
# failure, via trap). On Pages the client simply falls back to the built-in
# default config, exactly as it does locally when the backend is absent.
set -euo pipefail
cd "$(dirname "$0")/.."

export NEXT_STATIC_EXPORT=1
export NEXT_PUBLIC_BASE_PATH="${1:-/App/ar-armour}"

API_DIR="src/app/api"
STASH=".api-stash-pages"
restore() {
  if [ -d "$STASH" ]; then
    rm -rf "$API_DIR"
    mv "$STASH" "$API_DIR"
  fi
}
trap restore EXIT
[ -d "$API_DIR" ] && mv "$API_DIR" "$STASH"

npm ci
npm run build

restore
trap - EXIT
echo "Static export ready in out/ — deploy it under ${NEXT_PUBLIC_BASE_PATH}/"
