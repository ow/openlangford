#!/usr/bin/env bash
# The replay's own stack: a second local stack (project langford-replay, API on 55321, database on 55322) that holds
# only the synthetic records in seed.sql. Nothing here starts, empties or writes to the development database
# (langford-local, ports 54321 and 54322), so that one can stay in use.
#   stack.sh up     start it, empty it, load the synthetic records and the local admin
#   stack.sh web    the web app against it, on http://127.0.0.1:5183 (extra arguments go to `pnpm dev`)
#   stack.sh down   stop it and delete its data
set -euo pipefail
export LOCAL_DB_STACK=replay
here="$(cd "$(dirname "$0")" && pwd)"
source "$here/../lib.sh"
case "${1:-}" in
  up)
    "$LOCAL_DB_DIR/reset.sh"
    lpsql -q < "$here/seed.sql"
    echo "Replay records loaded into $LOCAL_DB_PROJECT (database on port $LOCAL_DB_PORT)."
    ;;
  web)
    shift
    # No scheduled jobs, and the Studio model's name so the toolbar offers its checks.
    STAFF_GLIMMER_MODEL=muse-glimmer-1.5:latest LOCAL_CRON=false exec "$LOCAL_DB_DIR/dev.sh" --port 5183 --host 127.0.0.1 "$@"
    ;;
  down)
    if [ "$LOCAL_DB_NATIVE" = 1 ]; then
      "$LOCAL_DB_DIR/native.sh" down
      rm -rf "$NATIVE_DIR/pgdata"
    else
      supa stop --no-backup
    fi
    ;;
  *) sed -n '2,7p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
