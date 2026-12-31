#!/usr/bin/env bash
# Independent so long checks never block interactive edits or meeting jobs.
set -euo pipefail
root="$(cd "$(dirname "$0")/../../.." && pwd)"
set -a
source "$root/.env"
set +a
cd "$root/apps/web"
node_modules/.bin/esbuild scripts/studio-check.ts --bundle --platform=node --format=esm \
  --packages=external --outfile=node_modules/.studio-check.mjs '--define:import.meta.env={}'
cd "$root/apps/pipeline"
exec .venv/bin/python -u worker.py --job-types check_page --poll-interval 3 --max-idle-interval 10
