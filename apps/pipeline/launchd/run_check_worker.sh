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
if [[ "${MATTER_INVESTIGATOR_SHADOW:-}" != "1" ]]; then
  exec .venv/bin/python -u worker.py --job-types check_page --poll-interval 3 --max-idle-interval 10
fi
# Separate consumers: the shadow worker can yield between turns without deadlocking Check.
.venv/bin/python -u worker.py --job-types investigate_matter --poll-interval 10 --max-idle-interval 60 &
shadow=$!
.venv/bin/python -u worker.py --job-types check_page --poll-interval 3 --max-idle-interval 10 &
quick=$!
trap 'kill "$quick" "$shadow" 2>/dev/null || true' EXIT
trap 'exit 0' TERM INT
while kill -0 "$shadow" 2>/dev/null && kill -0 "$quick" 2>/dev/null; do sleep 3; done
exit 1  # launchd restarts both if a consumer fails
