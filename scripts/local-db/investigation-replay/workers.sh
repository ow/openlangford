#!/usr/bin/env bash
# The Studio's three review consumers (check, investigation, quick fixes) against a LOCAL stack, for replaying
# Check from the toolbar. Never the production database: the settings come from the local Supabase stack, or from
# SUPABASE_URL and DATABASE_URL when both are already set to a loopback address, and the checkout's .env is not read.
#   scripts/local-db/investigation-replay/workers.sh [web origin, default http://127.0.0.1:5173]
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
source "$here/../lib.sh"
local_url='^http://(127\.0\.0\.1|localhost):[0-9]+$'
local_db='^postgres(ql)?://[^@/]*@(127\.0\.0\.1|localhost)[:/]'
if ! [[ "${SUPABASE_URL:-}" =~ $local_url && "${DATABASE_URL:-}" =~ $local_db ]]; then
  export_local_env
fi
[[ "$SUPABASE_URL" =~ $local_url && "$DATABASE_URL" =~ $local_db ]] || { echo "Refusing: not a local stack." >&2; exit 1; }
: "${SUPABASE_SECRET_KEY:?}" "${VITE_SUPABASE_PUBLISHABLE_DEFAULT_KEY:?}"
export REVIEW_ORIGIN="${1:-http://127.0.0.1:5173}"
export STAFF_GLIMMER_MODEL=muse-glimmer-1.5:latest REVIEW_AI_PROVIDER=ollama
export SUPABASE_KEY="$SUPABASE_SECRET_KEY" SUPABASE_SERVICE_KEY="$SUPABASE_SECRET_KEY"
# Nothing paid, nothing sent anywhere, and no .env (it holds production's settings on a real checkout).
export PYTHON_DOTENV_DISABLED=1 AI_USAGE_LOGGING=false OPENAI_API_KEY="" GEMINI_API_KEY=""
export SUPABASE_DB_PASSWORD="" SUPABASE_POOLER_REGION="" DISCORD_WEBHOOK_URL="" PIPELINE_EMAIL_OUTBOX=false ALERT_WORKER_KEY=""
export R2_ACCESS_KEY_ID="" R2_SECRET_ACCESS_KEY="" R2_ENDPOINT_URL="" R2_BUCKET_NAME=""

cd "$REPO_DIR/apps/web"
node_modules/.bin/esbuild scripts/studio-check.ts --bundle --platform=node --format=esm \
  --packages=external --outfile=node_modules/.studio-check.mjs '--define:import.meta.env={}' --log-level=warning
cd "$REPO_DIR/apps/pipeline"
echo "Review workers -> $SUPABASE_URL, pages from $REVIEW_ORIGIN, model on 127.0.0.1:11434" >&2
pids=()
.venv/bin/python -u worker.py --job-types check_page --poll-interval 3 --max-idle-interval 10 & pids+=($!)
.venv/bin/python -u worker.py --job-types investigate_matter --poll-interval 5 --max-idle-interval 10 & pids+=($!)
.venv/bin/python -u worker.py --job-types fix_page,find_matter_links --poll-interval 3 --max-idle-interval 10 & pids+=($!)
trap 'kill "${pids[@]}" 2>/dev/null || true' EXIT
trap 'exit 0' TERM INT
wait -n
exit 1
