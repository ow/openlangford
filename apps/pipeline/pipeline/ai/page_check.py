"""Durable Check jobs. A web tab is never the owner of a running review."""
from __future__ import annotations

from contextlib import closing
import json
import os
from pathlib import Path
import re
import subprocess
import sys

import psycopg2
from psycopg2.extras import Json

from pipeline.ai.providers.glimmer import MODEL

PIPELINE = Path(__file__).resolve().parents[2]
WEB = PIPELINE.parent / "web"
PATH = re.compile(r"/(?:meetings|matters|participants|properties|elections)/[^/\\?#\s]{1,284}")
FIELDS = ("kind", "title", "ai_flags", "ai_rated_history", "ai_page_issue",
          "ai_summary", "ai_guidance_version", "ai_entries", "ai_model")


def connect():
    return psycopg2.connect(os.environ["DATABASE_URL"], sslmode="require", connect_timeout=8)


def read_page(path):
    if not PATH.fullmatch(path) or path.split("/")[-1] in {".", "..", "closed"}:
        raise ValueError("Invalid review path")
    if os.environ.get("STAFF_GLIMMER_MODEL") != MODEL:
        raise RuntimeError("Local checks not configured")
    # The Node runner needs public data reads and review examples, not cloud
    # model credentials, a DB password or permission to send mail.
    env = {k: os.environ[k] for k in ("PATH", "SUPABASE_URL", "SUPABASE_SECRET_KEY")}
    env.update(PIPELINE_PYTHON=sys.executable, PYTHONPATH=str(PIPELINE),
               STAFF_GLIMMER_MODEL=MODEL, AI_USAGE_LOGGING="false", OPENAI_API_KEY="")
    result = subprocess.run(["node", str(WEB / "node_modules/.studio-check.mjs"), path],
                            cwd=PIPELINE, env=env, capture_output=True, timeout=1800)
    if result.returncode:
        raise RuntimeError("Studio page check failed; previous review preserved")
    data = json.loads(result.stdout)
    if set(data) != set(FIELDS) or data["ai_model"] != MODEL or not data["ai_summary"]:
        raise ValueError("Invalid local page check result")
    return data


def save(cur, path, version, data):
    # Any edit (including a staff rating) during generation wins. Never hold
    # a database connection open while the model is working.
    values = [Json(data[k]) if k in ("ai_flags", "ai_rated_history") else data[k] for k in FIELDS]
    if version is None:
        cur.execute(f"""insert into public.page_reviews(path, {','.join(FIELDS)}, ai_checked_at)
                        values (%s, {','.join(['%s']*len(FIELDS))}, now()) on conflict(path) do nothing""",
                    [path, *values])
    else:
        cur.execute(f"""update public.page_reviews set {','.join(k+'=%s' for k in FIELDS)},
                        ai_checked_at=now(), check_requested_at=null
                        where path=%s and xmin::text=%s""", [*values, path, version])
    if cur.rowcount != 1:
        raise RuntimeError("Review changed while checking; retry on the current page")


def run(job):
    path = job["args"]["path"]
    with closing(connect()) as db, db.cursor() as cur:
        cur.execute("select xmin::text, status from public.page_reviews where path=%s", (path,))
        row = cur.fetchone()
        if row and row[1] == "fixing":
            raise RuntimeError("An edit is still in progress")
    data = read_page(path)
    with closing(connect()) as db, db, db.cursor() as cur:
        cur.execute("""select 1 from public.pipeline_jobs where id=%s and status='running'
                       and locked_by=%s and attempt_count=%s for update""",
                    (job["id"], job["locked_by"], job["attempt_count"]))
        if not cur.fetchone():
            raise RuntimeError("Review job no longer active")
        save(cur, path, row[0] if row else None, data)
    return {"model": MODEL, "entries": data["ai_entries"], "flags": len(data["ai_flags"])}
