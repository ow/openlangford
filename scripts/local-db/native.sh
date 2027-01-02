#!/usr/bin/env bash
# The local stack without Docker, for machines that cannot run containers (Amp orbs): the system's Postgres 17 with
# pgvector, PostgREST and GoTrue as plain processes, and a small gateway on the Supabase API port. Same ports, roles
# and keys layout as `supabase start`, so every other script here works unchanged (lib.sh switches to it once
# `native.sh install` has run, or with LOCAL_DB_NATIVE=1). Local and disposable: nothing here can reach production.
#
#   native.sh install   packages and the two API binaries (what .agents/setup runs)
#   native.sh up        start it (first run creates the cluster, roles and keys); start.sh calls this
#   native.sh reset     empty database, same cluster and keys; reset.sh calls this
#   native.sh down      stop it
#   native.sh status    what is listening
#
# It is not the Supabase image: no storage, realtime, pg_net or pg_cron, and its Postgres is the distribution's.
set -euo pipefail
LOCAL_DB_NATIVE=1
source "$(dirname "$0")/lib.sh"

PG_BIN="${PG_BIN:-/usr/lib/postgresql/17/bin}"
POSTGREST_VERSION=v18.0
AUTH_VERSION=v2.201.0
DATA="$NATIVE_DIR/pgdata" BIN="$NATIVE_HOME/bin"
API_PORT="$LOCAL_API_PORT" DB_PORT="$LOCAL_DB_PORT" REST_PORT=$((LOCAL_API_PORT + 10)) AUTH_PORT=$((LOCAL_API_PORT + 11))
SERVICE="${LOCAL_DB_PROJECT%-local}"  # langford-db, or langford-replay-db for the replay's stack
admin_psql() { psql -X -q -h 127.0.0.1 -p "$DB_PORT" -U postgres -v ON_ERROR_STOP=1 "$@"; }
listening() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
wait_for() { local what="$1"; shift; for _ in $(seq 1 100); do "$@" && return 0; sleep 0.3; done; echo "Timed out waiting for $what" >&2; return 1; }
in_orb() { command -v amp >/dev/null 2>&1 && amp orb service list >/dev/null 2>&1; }

install() {
  local need=()
  [ -x "$PG_BIN/postgres" ] || need+=(postgresql-17)
  [ -e /usr/share/postgresql/17/extension/vector.control ] || need+=(postgresql-17-pgvector)
  if [ ${#need[@]} -gt 0 ]; then
    echo "Installing ${need[*]}"
    sudo apt-get update -qq && sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "${need[@]}" >/dev/null
  fi
  local rest auth
  case "$(uname -m)" in
    aarch64 | arm64) rest=aarch64 auth=arm64 ;;
    x86_64) rest=x86-64 auth=x86 ;;
    *) echo "No PostgREST and GoTrue builds for $(uname -m)" >&2; exit 1 ;;
  esac
  mkdir -p "$BIN/auth"
  if ! { [ -x "$BIN/postgrest" ] && "$BIN/postgrest" --version 2>/dev/null | grep -q "${POSTGREST_VERSION#v}"; }; then
    echo "Downloading PostgREST $POSTGREST_VERSION"
    curl -fsSL "https://github.com/PostgREST/postgrest/releases/download/$POSTGREST_VERSION/postgrest-$POSTGREST_VERSION-linux-static-$rest.tar.xz" | tar -xJ -C "$BIN"
  fi
  if [ "$(cat "$BIN/auth/.version" 2>/dev/null)" != "$AUTH_VERSION" ]; then
    echo "Downloading GoTrue $AUTH_VERSION"
    curl -fsSL "https://github.com/supabase/auth/releases/download/$AUTH_VERSION/auth-$AUTH_VERSION-$auth.tar.gz" | tar -xz -C "$BIN/auth"
    echo "$AUTH_VERSION" > "$BIN/auth/.version"
  fi
  touch "$NATIVE_HOME/installed"
}

# One JWT secret per machine, and the two API keys signed with it. Generated here, never committed.
keys() {
  [ -s "$NATIVE_DIR/env" ] && return
  local secret; secret="$(openssl rand -hex 24)"
  sign() {
    node -e 'const c=require("crypto"),b=(o)=>Buffer.from(JSON.stringify(o)).toString("base64url");
      const body=b({alg:"HS256",typ:"JWT"})+"."+b({role:process.argv[2],iss:"supabase-local",iat:1767225600,exp:2082758400});
      console.log(body+"."+c.createHmac("sha256",process.argv[1]).update(body).digest("base64url"))' "$secret" "$1"
  }
  (umask 077; printf 'LOCAL_JWT_SECRET=%s\nLOCAL_ANON_KEY=%s\nLOCAL_SERVICE_ROLE_KEY=%s\n' "$secret" "$(sign anon)" "$(sign service_role)" > "$NATIVE_DIR/env")
}

# One process of the stack in the foreground, with its settings. What a supervised service runs.
run() {
  source "$NATIVE_DIR/env"
  case "$1" in
    db) exec "$PG_BIN/postgres" -D "$DATA" ;;
    rest)
      export PGRST_DB_URI="postgres://authenticator:postgres@127.0.0.1:$DB_PORT/postgres" PGRST_DB_SCHEMAS=public PGRST_DB_ANON_ROLE=anon
      export PGRST_JWT_SECRET="$LOCAL_JWT_SECRET" PGRST_SERVER_HOST=127.0.0.1 PGRST_SERVER_PORT="$REST_PORT"
      export PGRST_DB_EXTRA_SEARCH_PATH=public,extensions PGRST_DB_MAX_ROWS=1000
      exec "$BIN/postgrest" ;;
    auth)
      cd "$BIN/auth"  # its migrations directory is beside the binary
      export GOTRUE_DB_DRIVER=postgres DATABASE_URL="postgres://supabase_auth_admin:postgres@127.0.0.1:$DB_PORT/postgres?sslmode=disable"
      export GOTRUE_DB_NAMESPACE=auth GOTRUE_JWT_SECRET="$LOCAL_JWT_SECRET" GOTRUE_JWT_EXP=86400 GOTRUE_JWT_AUD=authenticated
      export GOTRUE_JWT_DEFAULT_GROUP_NAME=authenticated GOTRUE_SITE_URL="${LOCAL_SITE_URL:-http://127.0.0.1:5173}"
      export API_EXTERNAL_URL="http://127.0.0.1:$API_PORT/auth/v1" GOTRUE_API_HOST=127.0.0.1 GOTRUE_API_PORT="$AUTH_PORT"
      export GOTRUE_MAILER_AUTOCONFIRM=true GOTRUE_EXTERNAL_EMAIL_ENABLED=true GOTRUE_DISABLE_SIGNUP=false
      exec ./auth "${2:-serve}" ;;
    api) PORT="$API_PORT" REST_PORT="$REST_PORT" AUTH_PORT="$AUTH_PORT" exec node "$LOCAL_DB_DIR/native-gateway.mjs" ;;
    *) echo "Unknown process: $1" >&2; exit 2 ;;
  esac
}

# In an orb each process is a supervised service (it survives CLI restarts and resumes); elsewhere a background job.
svc_start() {
  local name="$1" port="$2"
  listening "$port" && return 0
  if in_orb; then amp orb service start "$SERVICE-$name" --port "$port" --command "LOCAL_DB_STACK=$LOCAL_DB_STACK exec '$LOCAL_DB_DIR/native.sh' run $name" >/dev/null
  else nohup "$LOCAL_DB_DIR/native.sh" run "$name" >"$NATIVE_DIR/$name.log" 2>&1 & echo $! > "$NATIVE_DIR/$name.pid"; fi
  wait_for "$name on port $port" listening "$port"
}
svc_stop() {
  local name="$1"
  if in_orb; then amp orb service stop "$SERVICE-$name" >/dev/null 2>&1 || true
  elif [ -s "$NATIVE_DIR/$name.pid" ]; then kill "$(cat "$NATIVE_DIR/$name.pid")" 2>/dev/null || true; rm -f "$NATIVE_DIR/$name.pid"; fi
}

# The roles and schemas the Supabase image ships with, as far as the migrations and the API processes need them.
bootstrap() {
  PGOPTIONS="-c client_min_messages=warning" admin_psql -d postgres <<'SQL'
do $$ begin
  if not exists (select from pg_roles where rolname = 'anon') then create role anon nologin; end if;
  if not exists (select from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
  if not exists (select from pg_roles where rolname = 'service_role') then create role service_role nologin bypassrls; end if;
  if not exists (select from pg_roles where rolname = 'authenticator') then create role authenticator login noinherit password 'postgres'; end if;
  if not exists (select from pg_roles where rolname = 'supabase_auth_admin') then create role supabase_auth_admin login createrole password 'postgres'; end if;
  if not exists (select from pg_roles where rolname = 'supabase_admin') then create role supabase_admin login superuser password 'postgres'; end if;
end $$;
alter role postgres password 'postgres';
alter role supabase_auth_admin set search_path = auth, extensions;
grant anon, authenticated, service_role to authenticator;
create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;
create extension if not exists "uuid-ossp" with schema extensions;
create schema if not exists auth authorization supabase_auth_admin;
grant usage on schema public, extensions to anon, authenticated, service_role;
-- `supabase start` creates this; start.sh reads it to tell a brand-new database from one to bring up to date.
create schema if not exists supabase_migrations;
create table if not exists supabase_migrations.schema_migrations (version text primary key, statements text[], name text);
SQL
}

auth_ready() { [ "$(admin_psql -d postgres -Atc "select to_regprocedure('auth.uid()') is not null and to_regclass('auth.users') is not null" 2>/dev/null)" = t ]; }

up() {
  [ -e "$NATIVE_HOME/installed" ] || install
  keys
  if [ ! -s "$DATA/PG_VERSION" ]; then
    echo "Creating the local database cluster in $DATA"
    "$PG_BIN/initdb" -D "$DATA" -U postgres --auth=trust -E UTF8 >/dev/null
    # Loopback only, and tuned for speed over durability: this database is disposable.
    openssl req -new -x509 -days 3650 -nodes -subj "/CN=localhost" -out "$DATA/server.crt" -keyout "$DATA/server.key" 2>/dev/null
    chmod 600 "$DATA/server.key"
    printf "port = %s\nlisten_addresses = '127.0.0.1'\nunix_socket_directories = '%s'\nssl = on\nfsync = off\nsynchronous_commit = off\nfull_page_writes = off\n" \
      "$DB_PORT" "$NATIVE_DIR" >> "$DATA/postgresql.conf"
  fi
  svc_start db "$DB_PORT"
  wait_for "Postgres" pg_isready -q -h 127.0.0.1 -p "$DB_PORT"
  bootstrap
  # GoTrue's own migrations create auth.users and auth.uid(); the schema's policies and the admin account need both.
  auth_ready || "$LOCAL_DB_DIR/native.sh" run auth migrate >"$NATIVE_DIR/auth-migrate.log" 2>&1 || { tail -5 "$NATIVE_DIR/auth-migrate.log" >&2; exit 1; }
  svc_start auth "$AUTH_PORT"
  admin_psql -d postgres -c "grant usage on schema auth to anon, authenticated, service_role; grant execute on all functions in schema auth to anon, authenticated, service_role"
  svc_start rest "$REST_PORT"
  svc_start api "$API_PORT"
}

down() { for name in api rest auth db; do svc_stop "$name"; done; }

reset() {
  up
  svc_stop rest; svc_stop auth
  admin_psql -d template1 -c "drop database if exists postgres with (force)" -c "create database postgres"
  up
}

status() {
  for pair in "API:$API_PORT" "Postgres:$DB_PORT" "PostgREST:$REST_PORT" "GoTrue:$AUTH_PORT"; do
    printf '%-10s 127.0.0.1:%s  %s\n' "${pair%%:*}" "${pair##*:}" "$(listening "${pair##*:}" && echo up || echo down)"
  done
  echo "Database   postgresql://postgres:postgres@127.0.0.1:$DB_PORT/postgres"
}

mkdir -p "$NATIVE_DIR" "$NATIVE_HOME"
case "${1:-}" in
  install | up | down | reset | status) "$1" ;;
  run) shift; run "$@" ;;
  *) sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
