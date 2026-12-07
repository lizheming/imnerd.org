#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 2 ]]; then
  printf 'Usage: bash %s <git-ref> <empty-staging-directory>\n' "$0" >&2
  exit 2
fi

ref=$1
stage=$(cd -- "$2" && pwd -P)
if [[ -n $(find "$stage" -mindepth 1 -maxdepth 1 -print -quit) ]]; then
  printf 'Deployment staging directory must be empty.\n' >&2
  exit 2
fi

# Start from committed files only: no local secrets, database, or node_modules.
git archive --format=tar "$ref" | tar -xf - -C "$stage"
cd -- "$stage"

# The existing Weeny build command creates uploads -> $WEENY_DATA_DIR/uploads.
# Remove the tracked placeholder only; unexpected files should stop deployment.
if [[ -d uploads && ! -L uploads ]]; then
  rm -f -- uploads/.gitkeep
  rmdir -- uploads
elif [[ -e uploads || -L uploads ]]; then
  printf 'Unexpected uploads entry in deployment source.\n' >&2
  exit 2
fi

if [[ -n $(find . -name '.env' -o -name '.env.*' -o -name '*.sqlite' -o -name '*.sqlite-*') ]]; then
  printf 'Deployment source must not contain environment files or SQLite data.\n' >&2
  exit 2
fi

# Weeny uses npm ci in its existing build. Generate the lock in staging only.
npm install --package-lock-only --ignore-scripts --omit=dev --no-audit --no-fund
test -s package-lock.json
