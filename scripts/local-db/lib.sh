# Shared settings for scripts/local-db/*.sh (sourced, not run).
LOCAL_DB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$LOCAL_DB_DIR/../.." && pwd)"
SUPABASE_CLI_VERSION="${SUPABASE_CLI_VERSION:-3.0.0}"

# Which stack. "local" is the development database (project langford-local), which may hold a copy of the public
# data. "replay" is a second, separate stack for investigation-replay/ (project langford-replay: its own containers,
# volume and ports), so a replay never starts, empties or writes to the development database. Its scripts set this.
LOCAL_DB_STACK="${LOCAL_DB_STACK:-local}"
case "$LOCAL_DB_STACK" in
  local) LOCAL_DB_PROJECT=langford-local LOCAL_DB_WORKDIR="$LOCAL_DB_DIR" LOCAL_API_PORT=54321 LOCAL_DB_PORT=54322 ;;
  replay) LOCAL_DB_PROJECT=langford-replay LOCAL_DB_WORKDIR="$LOCAL_DB_DIR/investigation-replay" LOCAL_API_PORT=55321 LOCAL_DB_PORT=55322 ;;
  *) echo "Unknown LOCAL_DB_STACK: $LOCAL_DB_STACK (local or replay)" >&2; return 1 2>/dev/null || exit 1 ;;
esac
# The container is always the stack's own: an override left in the shell must not point one stack at the other.
DB_CONTAINER="supabase_db_$LOCAL_DB_PROJECT"

supa() { npx --yes "supabase@$SUPABASE_CLI_VERSION" --workdir "$LOCAL_DB_WORKDIR" "$@"; }

# psql inside the local database container (never a remote database).
lpsql() { docker exec -i -e PGOPTIONS="${PGOPTIONS:-}" "$DB_CONTAINER" psql -X -U "${PGUSER_LOCAL:-postgres}" -d "${LOCAL_DB_NAME:-postgres}" -v ON_ERROR_STOP=1 "$@"; }

local_db_running() { docker ps --format '{{.Names}}' | grep -qx "$DB_CONTAINER"; }

# Where a machine that cannot run containers keeps the same stack as plain processes (native.sh). Amp orbs are such
# machines: .agents/setup runs `native.sh install`, which leaves the marker that switches every script here over.
# LOCAL_DB_NATIVE=0 or 1 overrides the marker.
# The binaries are shared; each stack has its own cluster and keys.
NATIVE_HOME="${LOCAL_DB_NATIVE_DIR:-$HOME/.local/share/langford-local}"
NATIVE_DIR="$NATIVE_HOME"; [ "$LOCAL_DB_STACK" = local ] || NATIVE_DIR="$NATIVE_HOME/$LOCAL_DB_STACK"
if [ "${LOCAL_DB_NATIVE:-$([ -e "$NATIVE_HOME/installed" ] && echo 1 || echo 0)}" = 1 ]; then
  LOCAL_DB_NATIVE=1
  supa() { echo "The Docker-free local stack has no Supabase CLI (supabase $*). Use scripts/local-db/native.sh." >&2; return 1; }
  lpsql() { PGOPTIONS="${PGOPTIONS:-}" psql -X -h 127.0.0.1 -p "$LOCAL_DB_PORT" -U "${PGUSER_LOCAL:-postgres}" -d "${LOCAL_DB_NAME:-postgres}" -v ON_ERROR_STOP=1 "$@"; }
  local_db_running() { pg_isready -q -h 127.0.0.1 -p "$LOCAL_DB_PORT"; }
else
  LOCAL_DB_NATIVE=0
fi

# Exports the local stack's connection settings into this shell (nothing is written to disk).
export_local_env() {
  local status
  if [ "$LOCAL_DB_NATIVE" = 1 ]; then
    { [ -s "$NATIVE_DIR/env" ] && local_db_running; } || { echo "The local stack is not running (scripts/local-db/start.sh)." >&2; return 1; }
    source "$NATIVE_DIR/env"
    LOCAL_API_URL="http://127.0.0.1:$LOCAL_API_PORT" LOCAL_DB_URL="postgresql://postgres:postgres@127.0.0.1:$LOCAL_DB_PORT/postgres"
    LOCAL_PUBLISHABLE_KEY="$LOCAL_ANON_KEY" LOCAL_SECRET_KEY="$LOCAL_SERVICE_ROLE_KEY"
  else
    status="$(supa status -o env 2>/dev/null)" || { echo "Local Supabase is not running (scripts/local-db/start.sh)." >&2; return 1; }
    eval "$(printf '%s\n' "$status" | grep -E '^(API_URL|DB_URL|PUBLISHABLE_KEY|SECRET_KEY|ANON_KEY|SERVICE_ROLE_KEY)=' | sed 's/^/LOCAL_/')"
  fi
  case "$LOCAL_API_URL" in http://127.0.0.1:*|http://localhost:*) ;; *) echo "Refusing: API URL is not local ($LOCAL_API_URL)" >&2; return 1;; esac
  # The stack that answered must be the one asked for (a wrong workdir would otherwise go unnoticed).
  case "$LOCAL_API_URL" in *":$LOCAL_API_PORT") ;; *) echo "Refusing: $LOCAL_API_URL is not the $LOCAL_DB_STACK stack's API port ($LOCAL_API_PORT)" >&2; return 1;; esac
  export SUPABASE_URL="$LOCAL_API_URL" VITE_SUPABASE_URL="$LOCAL_API_URL"
  export SUPABASE_SECRET_KEY="$LOCAL_SECRET_KEY" SUPABASE_PUBLISHABLE_DEFAULT_KEY="$LOCAL_PUBLISHABLE_KEY"
  export VITE_SUPABASE_PUBLISHABLE_DEFAULT_KEY="$LOCAL_PUBLISHABLE_KEY"
  export DATABASE_URL="$LOCAL_DB_URL"
}
