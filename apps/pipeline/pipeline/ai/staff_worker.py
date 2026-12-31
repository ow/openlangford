"""Serve short-lived, staff-only model calls over the existing database connection.

The worker only makes outbound connections; no public tunnel or inbound Ollama
access. Take the prompt out of the row at claim time and never log the content.
"""
from __future__ import annotations

import json
import logging
import os
import select
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing

import psycopg2
from psycopg2.extras import Json

from pipeline.ai.providers.base import ResponseSchema, TextPart
from pipeline.ai.providers.glimmer import MODEL, GlimmerProvider

LOG = logging.getLogger(__name__)
CLAIM = """
with pending as (
  select id, payload from langford_inference.requests
  where claimed_at is null and expires_at > now()
  order by expires_at limit %s for update skip locked
)
update langford_inference.requests r set claimed_at = now(), payload = null
from pending where r.id = pending.id
returning r.id, pending.payload, extract(epoch from r.expires_at - now())
"""


def infer(payload, seconds):
    try:
        if payload["model"] != MODEL or seconds <= 0:
            raise ValueError("Invalid or expired request")
        schema = payload.get("jsonSchema")
        # The grammar constrains the shape but the model also needs to see
        # the field descriptions (especially suggested fixes and evidence).
        system = payload["system"]
        if schema:
            system += "\nFollow the field descriptions in this output schema:\n" + json.dumps(schema["schema"])
        result = GlimmerProvider().generate(
            model=MODEL, system=system, content=[TextPart(payload["prompt"])],
            timeout=min(570, float(seconds)),
            schema=ResponseSchema(schema["name"], schema["schema"], True) if schema else None,
        )
        return {"text": result.text, "inputTokens": result.usage.input_tokens or 0,
                "outputTokens": result.usage.output_tokens or 0}
    except Exception as exc:
        LOG.warning("Staff inference failed (%s)", type(exc).__name__)
        return {"error": True}


def serve(db, pool):
    db.autocommit = True
    running = {}
    with db.cursor() as cur:
        cur.execute("listen langford_inference_ready")
        while True:
            for task in list(running):
                if task.done():
                    rid = running.pop(task)
                    cur.execute("""update langford_inference.requests set answer = %s
                                   where id = %s and expires_at > now()""", (Json(task.result()), rid))
            slots = 4 - len(running)
            if slots:
                if not running:
                    cur.execute("delete from langford_inference.requests where expires_at <= now()")
                cur.execute(CLAIM, (slots,))
                for rid, payload, seconds in cur.fetchall():
                    running[pool.submit(infer, payload, seconds)] = rid
            # No prompts in NOTIFY. Sweep for expired rows and missed wakeups
            # on a slow timer, including after a session reconnect.
            if running:
                time.sleep(0.25)
            elif select.select([db], [], [], 30)[0]:
                db.poll()
            db.notifies.clear()


def run():
    with ThreadPoolExecutor(max_workers=4) as pool:
        while True:
            try:
                # LISTEN requires the session pooler, not transaction mode.
                db_url = os.environ["DATABASE_URL"]
                port = os.environ.get("STAFF_GLIMMER_SESSION_PORT")
                with closing(psycopg2.connect(db_url, port=port, connect_timeout=8,
                                              sslmode="require", keepalives_idle=20, keepalives_interval=5,
                                              keepalives_count=3)) as db:
                    serve(db, pool)
            except Exception as exc:
                LOG.warning("Staff worker reconnecting (%s)", type(exc).__name__)
                time.sleep(10)


def start():
    if os.getenv("STAFF_GLIMMER_MODEL") == MODEL:
        threading.Thread(target=run, daemon=True, name="staff-glimmer").start()


if __name__ == "__main__":
    import sys
    print(json.dumps(infer(json.load(sys.stdin), 570)))
