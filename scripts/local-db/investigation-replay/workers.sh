#!/usr/bin/env bash
# The Studio's three review consumers (check, investigation, quick fixes) against the replay's own stack, for
# replaying Check from the toolbar. Never the production database and never the development one (langford-local):
# the settings come from the replay stack alone, whatever the shell holds, and the checkout's .env is not read.
#   scripts/local-db/investigation-replay/workers.sh [web origin, default http://127.0.0.1:5183]
set -euo pipefail
export LOCAL_DB_STACK=replay
here="$(cd "$(dirname "$0")" && pwd)"
source "$here/../lib.sh"
unset SUPABASE_URL DATABASE_URL SUPABASE_SECRET_KEY VITE_SUPABASE_PUBLISHABLE_DEFAULT_KEY
export_local_env
[ "$SUPABASE_URL" = "http://127.0.0.1:$LOCAL_API_PORT" ] || { echo "Refusing: not the replay stack." >&2; exit 1; }
case "$DATABASE_URL" in *"@127.0.0.1:$LOCAL_DB_PORT/"*) ;; *) echo "Refusing: not the replay stack's database." >&2; exit 1 ;; esac
export REVIEW_ORIGIN="${1:-http://127.0.0.1:5183}"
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
# Until one consumer stops. (`wait -n` needs bash 4.3; macOS ships 3.2.)
while :; do
  for pid in "${pids[@]}"; do kill -0 "$pid" 2>/dev/null || exit 1; done
  sleep 3
done
