"""Durable Check jobs. A web tab is never the owner of a running review."""
from __future__ import annotations

from contextlib import closing
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import threading
import sys

import psycopg2
from psycopg2.extras import Json
from psycopg2.errors import UniqueViolation

from pipeline.ai.providers.glimmer import MODEL
from pipeline.db import run_write

PIPELINE = Path(__file__).resolve().parents[2]
WEB = PIPELINE.parent / "web"
PATH = re.compile(r"/(?:meetings|matters|participants|properties|elections)/[^/\\?#\s]{1,284}")
FIELDS = ("kind", "title", "ai_flags", "ai_rated_history", "ai_page_issue",
          "ai_summary", "ai_guidance_version", "ai_entries", "ai_model")
# Replaying a check against a local dev server and database. Anything else reads the public site.
LOOPBACK = re.compile(r"http://(?:127\.0\.0\.1|localhost):\d{2,5}")
# Built from apps/web/scripts/studio-check.ts. The read-only run builds its own copy, so trying a branch
# never replaces the runner a working consumer is using.
RUNNER, UNSAVED_RUNNER = ".studio-check.mjs", ".studio-check-unsaved.mjs"


class ReviewRetry(RuntimeError):
    """The page changed, or an edit/lead started after claim. No stale save."""

    def __init__(self, reason, *, waiting=False):
        super().__init__(reason)
        self.waiting = waiting


def release_retry(job, reason, *, waiting=False, stale_before=None):
    """Release only this lease. A queued successor wins over re-running its
    predecessor; if there isn't one, retry the same job on fresh input.
    The queued unique index is authoritative even if a new request arrives
    between the SELECT and UPDATE. The losing transaction is rolled back.
    """
    def release(cur):
        cur.execute("""select attempt_count, max_attempts from public.pipeline_jobs
                       where id=%s and status='running' and locked_by=%s and attempt_count=%s
                       and (%s::timestamptz is null or locked_at < %s::timestamptz) for update""",
                    (job["id"], job["locked_by"], job["attempt_count"], stale_before, stale_before))
        row = cur.fetchone()
        if not row:
            return "lease_lost"
        cur.execute("""select 1 from public.pipeline_jobs where status='queued'
                       and job_type='check_page' and args->>'path'=%s""", (job["args"]["path"],))
        successor = cur.fetchone()
        tries, maximum = row
        status = "cancelled" if successor else "failed" if tries >= maximum and not waiting else "queued"
        cur.execute("""update public.pipeline_jobs set status=%s, locked_by=null, locked_at=null,
                       finished_at=case when %s='queued' then null else now() end, last_error=%s,
                       attempt_count=%s where id=%s""",
                    (status, status, reason, max(0, tries-1) if waiting and status == "queued" else tries, job["id"]))
        return status
    try:
        return run_write(release, opener=connect)
    except UniqueViolation:
        # A queued successor arrived concurrently. Re-read its committed
        # row under a fresh transaction and cancel the obsolete running job.
        return run_write(release, opener=connect)


def connect():
    return psycopg2.connect(os.environ["DATABASE_URL"], sslmode="require", connect_timeout=8)


def watch_priority(marker, stopped):
    # Only while an investigation is active. Never expose credentials to the investigator.
    while not stopped.is_set():
        try:
            with closing(connect()) as db, db.cursor() as cur:
                cur.execute("set local statement_timeout = '3s'")
                cur.execute("""select 1 from public.pipeline_jobs where status in ('queued','running')
                              and job_type in ('check_page','fix_page','find_matter_links')
                              and priority >= 0 limit 1""")
                if cur.fetchone():
                    marker.touch()
                else:
                    marker.unlink(missing_ok=True)
        except (psycopg2.Error, OSError):
            marker.touch()
        stopped.wait(8)


def investigation_output(data):
    """The investigator proposes; it never rates, verifies or resolves a flag."""
    report, flags = data.get("report"), data.get("flags")
    return (isinstance(data.get("shadow"), dict) and isinstance(report, dict) and isinstance(flags, list)
            and type(data.get("stale")) is bool and report.get("status") in ("complete", "incomplete")
            and report.get("status") == data["shadow"].get("status")
            and all(isinstance(f, dict) and f.get("source") == "investigation" and f.get("verdict") is None
                    and not f.get("fixed") and isinstance(f.get("research"), dict)
                    and f["research"].get("verified") is False and isinstance(f["research"].get("ref"), str)
                    and isinstance(f.get("excerpt"), str) and isinstance(f.get("reason"), str) for f in flags))


def read_page(path, *, investigation_digest=None, snapshot=None, capture=False, unsaved=False):
    """One run of the Node runner. `unsaved` is the read-only run (main, below): it takes the page's snapshot
    with the public key instead of running the check, and never looks at the job queue."""
    if not PATH.fullmatch(path) or path.split("/")[-1] in {".", "..", "closed"}:
        raise ValueError("Invalid review path")
    if os.environ.get("STAFF_GLIMMER_MODEL") != MODEL:
        raise RuntimeError("Local checks not configured")
    investigating = investigation_digest is not None
    if unsaved and not path.startswith("/matters/"):
        raise ValueError("Only a topic is investigated")
    # The Node runner needs public data reads and review examples, not cloud
    # model credentials, a DB password or permission to send mail.
    key = "VITE_SUPABASE_PUBLISHABLE_DEFAULT_KEY" if investigating or unsaved else "SUPABASE_SECRET_KEY"
    env = {k: os.environ[k] for k in ("PATH", "SUPABASE_URL", key)}
    if LOOPBACK.fullmatch(os.environ.get("REVIEW_ORIGIN", "")):
        env["REVIEW_ORIGIN"] = os.environ["REVIEW_ORIGIN"]
    env.update(PIPELINE_PYTHON=sys.executable, PYTHONPATH=str(PIPELINE),
               STAFF_GLIMMER_MODEL=MODEL, AI_USAGE_LOGGING="false", OPENAI_API_KEY="", PYTHON_DOTENV_DISABLED="1")
    cmd = ["node", str(WEB / "node_modules" / (UNSAVED_RUNNER if unsaved else RUNNER)), path]
    if investigating:
        if not path.startswith("/matters/") or not re.fullmatch("[a-f0-9]{64}", investigation_digest):
            raise ValueError("Invalid investigation inputs")
        if not snapshot:
            raise ValueError("Missing investigation snapshot")
        cmd.extend(["--investigate", investigation_digest])
    elif unsaved:
        cmd.extend(["--snapshot", "-"] if snapshot else ["--snapshot"])
    elif capture:
        cmd.append("--capture")
    with tempfile.TemporaryDirectory(prefix="review-run-") as tmp:
        stop = threading.Event()
        watcher = None
        if investigating and not unsaved:
            marker = Path(tmp) / "pause"
            marker.touch()
            env["REVIEW_PAUSE_FILE"] = str(marker)
            watcher = threading.Thread(target=watch_priority, args=(marker, stop), daemon=True)
            watcher.start()
        try:
            result = subprocess.run(cmd, cwd=PIPELINE, env=env, capture_output=True, timeout=1800,
                                    input=snapshot.encode() if snapshot else None)
        finally:
            stop.set()
            if watcher:
                watcher.join(timeout=15)
    if result.returncode == 75 and path.startswith("/properties/"):
        raise ReviewRetry("Address changed while checking")
    if result.returncode:
        failure = RuntimeError("Studio page check failed; previous review preserved")
        # Shown only by the read-only run, to the person at the terminal. The worker never passes it on.
        failure.detail = (result.stderr or b"").decode(errors="replace").strip()[-2000:]
        raise failure
    data = json.loads(result.stdout)
    if (data.get("ai_model") != MODEL or not isinstance(data.get("trace"), dict)
            or not re.fullmatch("[a-f0-9]{64}", data.get("digest", ""))):
        raise ValueError("Missing review trace or fingerprint")
    if investigating:
        if data["digest"] != investigation_digest or not investigation_output(data):
            raise ValueError("Investigation did not match its page")
    elif unsaved:
        if set(data) != {"snapshot", "digest", "trace", "ai_model"} or not isinstance(data["snapshot"], str):
            raise ValueError("Invalid page snapshot")
    elif set(data) != set(FIELDS) | {"trace", "digest", "snapshot"} or not data["ai_summary"]:
        raise ValueError("Invalid local page check result")
    return data


def save(cur, path, version, data, investigation=None):
    # Any edit (including a staff rating) during generation wins. Never hold
    # a database connection open while the model is working.
    # A new check replaces the last investigation's report: "queued" for a topic, nothing for other pages.
    values = [Json(data[k]) if k in ("ai_flags", "ai_rated_history") else data[k] for k in FIELDS]
    values.append(Json(investigation) if investigation else None)
    if version is None:
        cur.execute(f"""insert into public.page_reviews(path, {','.join(FIELDS)}, ai_investigation, ai_checked_at)
                        values (%s, {','.join(['%s']*len(values))}, now()) on conflict(path) do nothing""",
                    [path, *values])
    else:
        cur.execute(f"""update public.page_reviews set {','.join(k+'=%s' for k in FIELDS)},
                        ai_investigation=%s, ai_checked_at=now(), check_requested_at=null
                        where path=%s and xmin::text=%s""", [*values, path, version])
    if cur.rowcount != 1:
        if path.startswith("/properties/"):
            raise ReviewRetry("Review changed while checking")
        raise RuntimeError("Review changed while checking; retry on the current page")


def same_recommendation(a, b):
    research = lambda f: ((f.get("research") or {}).get("ref"), (f.get("research") or {}).get("quote"))
    return all(a.get(k) == b.get(k) for k in ("key", "problem", "excerpt", "fix")) and research(a) == research(b)


def already_flagged(flag, flags):
    """The reader already says this entry is another story: the investigation's records are shown with that flag
    (the report keeps the finding), and the editor is not asked the same question twice. A flag staff said no to
    does not count: sourced evidence is then something new."""
    return flag.get("finding") == "different_subject" and any(
        f.get("source") != "investigation" and f.get("problem") == "different_story" and f.get("key") == flag.get("key")
        and not f.get("fixed") and not f.get("setAside") and f.get("verdict") != "disagree" for f in flags)


def merge_investigation(cur, path, parent, data):
    """Add the investigation's findings to the check they belong to, and its report beside them.

    The review row may have changed many times since the check (ratings, notes): only the flag list is
    appended to, so every existing flag keeps its position and its rating. A newer check owns the row:
    an older investigation is then dropped. Findings for a page that has changed since, or that is being
    fixed right now, are reported but not added. Nothing is rated, resolved or marked reviewed here.
    """
    cur.execute("""select ai_flags, ai_rated_history, status, ai_investigation
                   from public.page_reviews where path=%s for update""", (path,))
    row = cur.fetchone()
    current = row[3] if row else None
    if not isinstance(current, dict) or current.get("job") != parent or current.get("status") != "queued":
        return {"status": "superseded", "added": 0}
    report = dict(data["report"])
    stale = report["status"] != "failed" and (data["stale"] or row[2] == "fixing")
    flags = list(row[0] or [])
    added = 0
    if not stale:
        for flag in data["flags"]:
            if any(same_recommendation(flag, f) for f in flags if not f.get("fixed") and not f.get("setAside")):
                continue
            if already_flagged(flag, flags):
                continue
            # Staff already said no to this exact finding on this exact text: don't ask again.
            if any(same_recommendation(flag, f) and f.get("verdict") == "disagree" for f in row[1] or []):
                flag = {**flag, "verdict": "disagree"}
            flags.append(flag)
            added += 1
    report.update(status="stale" if stale else report["status"], job=parent, queued_at=current.get("queued_at"),
                  finished_at=datetime.now(timezone.utc).isoformat(), added=added)
    cur.execute("update public.page_reviews set ai_flags=%s, ai_investigation=%s where path=%s",
                (Json(flags), Json(report), path))
    return {"status": report["status"], "added": added}


def save_trace(cur, job, data, parent=None):
    # A retry after a crash cannot silently pair an investigation with a different check.
    # (The columns keep the names they had while investigations were a trial: shadow_of, shadow_result.)
    cur.execute("""insert into langford_inference.review_runs
                   (job_id,path,model,digest,trace,shadow_of,shadow_result,page_snapshot)
                   values (%s,%s,%s,%s,%s,%s,%s,%s) on conflict(job_id) do nothing""",
                (job["id"], job["args"]["path"], MODEL, data["digest"], Json(data["trace"]),
                 parent, Json(data["shadow"]) if parent is not None else None, data.get("snapshot")))
    if cur.rowcount != 1:
        raise RuntimeError("A review result already exists for this job")
    cur.execute("delete from langford_inference.review_runs where checked_at < now() - interval '90 days'")


def property_input(cur, slug, *, lock=False):
    # The quick worker can rewrite the lead without touching page_reviews.xmin.
    # Only compare the reviewed text, not unrelated address-search bookkeeping.
    cur.execute("""select p.id, p.meta->>'summary', exists (
                       select 1 from public.pipeline_jobs j where j.job_type='property_lead'
                       and j.status in ('queued','running') and j.args->>'property_id'=p.id::text)
                   from public.properties p where p.slug=%s""" + (" for share" if lock else ""), (slug,))
    return cur.fetchone()


def address_input(slug):
    # Normally the claim gate leaves dependent jobs queued. Close the race
    # where a lead is enqueued between claim and the first read; never sleep
    # in a claimed check or hold a connection waiting for another worker.
    with closing(connect()) as db, db.cursor() as cur:
        current = property_input(cur, slug)
    if current is not None and current[2]:
        raise ReviewRetry("Waiting for address lead", waiting=True)
    return current


def run(job):
    path = job["args"]["path"]
    investigating = job.get("job_type") == "investigate_matter"
    parent = job["args"].get("quick_job") if investigating else None
    with closing(connect()) as db, db.cursor() as cur:
        cur.execute("select 1 from langford_inference.review_runs where job_id=%s", (job["id"],))
        if cur.fetchone():
            return {"model": MODEL, "saved": True}
        if investigating:
            if type(parent) is not int or not path.startswith("/matters/"):
                raise ValueError("Not a matter investigation")
            cur.execute("""select digest,page_snapshot from langford_inference.review_runs
                           where job_id=%s and path=%s and shadow_of is null""", (parent, path))
            prior = cur.fetchone()
            if not prior:
                raise RuntimeError("Missing original check")
        else:
            cur.execute("select xmin::text, status from public.page_reviews where path=%s", (path,))
            row = cur.fetchone()
            if row and row[1] == "fixing":
                if path.startswith("/properties/"):
                    raise ReviewRetry("Waiting for property edit", waiting=True)
                raise RuntimeError("An edit is still in progress")
    slug = path.split("/")[-1] if path.startswith("/properties/") and not investigating else None
    address = address_input(slug) if slug else None
    # Every check of a topic is followed by an independent investigation of the records, on the page as checked.
    capture = not investigating and path.startswith("/matters/")
    if investigating:
        try:
            data = read_page(path, investigation_digest=prior[0], snapshot=prior[1])
        except (OSError, KeyError, RuntimeError, ValueError, subprocess.SubprocessError) as exc:
            # A failure is a result staff must see, never a clean one. No exception text or prompts reach them.
            why = ("It ran past the Studio's 30-minute limit and was stopped."
                   if isinstance(exc, subprocess.TimeoutExpired) else "It did not run to the end on the Studio.")
            data = {"digest": prior[0], "trace": {"failed": True, "kind": type(exc).__name__},
                    "shadow": {"status": "incomplete", "findings": [], "unmet": ["Worker failure"]},
                    "stale": False, "flags": [],
                    "report": {"version": 1, "status": "failed", "digest": prior[0], "gaps": [why]}}
    else:
        data = read_page(path, capture=capture)

    # The pool can hand us a read-only backend. Retry only the save, never the model call.
    def persist(cur):
        cur.execute("""select 1 from public.pipeline_jobs where id=%s and status='running'
                       and locked_by=%s and attempt_count=%s for update""",
                    (job["id"], job["locked_by"], job["attempt_count"]))
        if not cur.fetchone():
            raise RuntimeError("Review job no longer active")
        if slug and property_input(cur, slug, lock=True) != address:
            raise ReviewRetry("Address changed while checking")
        save_trace(cur, job, data, parent)
        if investigating:
            return {"model": MODEL, "investigation": True, **merge_investigation(cur, path, parent, data)}
        queued = {"version": 1, "status": "queued", "job": job["id"], "digest": data["digest"],
                  "queued_at": datetime.now(timezone.utc).isoformat()} if capture else None
        save(cur, path, row[0] if row else None, data, queued)
        if capture:
            # Behind staff work and cron (both at priority 0 or more). A toolbar Check goes ahead of a
            # Pre-check batch. Only the newest check of a page is investigated.
            cur.execute("""update public.pipeline_jobs set status='cancelled', finished_at=now(),
                           last_error='Replaced by a newer check'
                           where job_type='investigate_matter' and status='queued' and args->>'path'=%s""", (path,))
            cur.execute("""insert into public.pipeline_jobs
                          (municipality_id, job_type, args, priority, max_attempts)
                          values (%s, 'investigate_matter', %s, %s, 1) on conflict do nothing""",
                        (job["municipality_id"], Json({"path": path, "quick_job": job["id"]}),
                         -5 if (job.get("priority") or 0) >= 10 else -10))
        return {"model": MODEL, "entries": data["ai_entries"], "flags": len(data["ai_flags"])}

    return run_write(persist, opener=connect)


def main(argv):
    """Investigate one topic the way a check of it would, and save nothing.

        .venv/bin/python -m pipeline.ai.page_check /matters/<slug> [--output FILE] [--snapshot FILE]

    Reads the public page and the public records with the site's publishable key (from apps/web/wrangler.toml; no
    .env value is used), asks only the local model, and prints what the worker would add to the review. With
    --origin http://127.0.0.1:5173 it reads a local dev server and the local stack in SUPABASE_URL instead.

    The same runner, limits and refusals as the worker's (read_page). It holds the public key only and opens no
    database connection, so it cannot read a review, a job or a staff rating: whether a finding repeats a flag
    already on the review is not decided here.
    """
    import tomllib
    usage = ("usage: python -m pipeline.ai.page_check /matters/<slug> [--output FILE] [--snapshot FILE]"
             " [--origin http://127.0.0.1:PORT]")
    options = {"--output": None, "--origin": None, "--snapshot": None}
    paths = []
    rest = list(argv)
    while rest:
        arg = rest.pop(0)
        if arg in options and rest:
            options[arg] = rest.pop(0)
        elif arg.startswith("-"):
            raise SystemExit(usage)
        else:
            paths.append(arg)
    if len(paths) != 1 or not re.fullmatch(r"/matters/[a-z0-9-]+", paths[0]):
        raise SystemExit(usage)
    path, output, origin = paths[0], options["--output"], options["--origin"]
    if output and Path(output).exists():
        raise SystemExit(f"{output} exists; name a new file.")
    kept = None
    if options["--snapshot"]:
        # A page kept by an earlier check (review_runs.page_snapshot), or an earlier --output of this command.
        try:
            kept = Path(options["--snapshot"]).read_text()
            for _ in range(3):  # the text itself, a JSON string holding it, or a result that carries it
                value = json.loads(kept)
                inner = value if isinstance(value, str) else value.get("snapshot") if isinstance(value, dict) else None
                if not isinstance(inner, str):
                    break
                kept = inner  # passed on as written: the fingerprint is of this text's page
            if not isinstance(value, dict) or not {"page", "matter"} <= set(value):
                raise ValueError
        except (OSError, ValueError):
            raise SystemExit("--snapshot needs a file holding a check's page snapshot: {\"page\": …, \"matter\": …}.")
    if origin:
        if not LOOPBACK.fullmatch(origin) or not LOOPBACK.fullmatch(os.environ.get("SUPABASE_URL", "")):
            raise SystemExit("--origin is for a local dev server, with SUPABASE_URL set to the local stack.")
        if not os.environ.get("VITE_SUPABASE_PUBLISHABLE_DEFAULT_KEY"):
            raise SystemExit("Set VITE_SUPABASE_PUBLISHABLE_DEFAULT_KEY to the local stack's publishable key.")
        os.environ["REVIEW_ORIGIN"] = origin
    else:
        public = tomllib.loads((WEB / "wrangler.toml").read_text())["vars"]
        os.environ.update(SUPABASE_URL=public["VITE_SUPABASE_URL"],
                          VITE_SUPABASE_PUBLISHABLE_DEFAULT_KEY=public["VITE_SUPABASE_PUBLISHABLE_DEFAULT_KEY"])
        os.environ.pop("REVIEW_ORIGIN", None)
        origin = "https://openlangford.ca"
    os.environ["STAFF_GLIMMER_MODEL"] = MODEL
    subprocess.run(["node_modules/.bin/esbuild", "scripts/studio-check.ts", "--bundle", "--platform=node", "--format=esm",
                    "--packages=external", f"--outfile=node_modules/{UNSAVED_RUNNER}", "--define:import.meta.env={}",
                    "--log-level=warning"], cwd=WEB, check=True)
    print(f"{origin}{path}\n  read-only: public key, local model ({MODEL}), nothing is saved", flush=True)
    started = datetime.now(timezone.utc)
    failures = (OSError, KeyError, RuntimeError, ValueError, subprocess.SubprocessError)
    said = lambda exc: (getattr(exc, "detail", "").splitlines() or [str(exc)])[-1]
    try:
        # The snapshot a check keeps for its investigation: the page as it reads now, and its topic.
        page = read_page(path, unsaved=True, snapshot=kept)
    except failures as exc:
        print(f"  could not {'use that snapshot' if kept else 'read the page as a check would'}: {said(exc)}")
        return 1
    try:
        data = {"snapshot": page["snapshot"], **read_page(
            path, investigation_digest=page["digest"], snapshot=page["snapshot"], unsaved=True)}
    except failures as exc:
        # What the worker saves as "did not finish", with the runner's own words for the person at the terminal.
        why = "it ran past the 30-minute limit" if isinstance(exc, subprocess.TimeoutExpired) else said(exc)
        print(f"  the investigation did not finish: {why}\n  the review bar would say so and add no flag")
        return 1
    report, flags = data["report"], data["flags"]
    counts = report.get("counts") or {}
    took = round((datetime.now(timezone.utc) - started).total_seconds())
    cited = lambda sources: "".join(f"\n        {s['date']} {s['ref']} “{s['quote'][:160]}”" for s in sources or [])
    print(f"  page fingerprint {data['digest'][:12]}")
    print(f"  investigation {report['status']}: {counts.get('searches')} lookups, {counts.get('reads')} records read, "
          f"{len(report.get('timeline') or [])} dated steps, {took} s")
    if kept:
        print("  the page investigated is the one in the snapshot" + (
            ", which reads differently from the public page now" if data["stale"]
            else ", and the public page still reads the same"))
    if data["stale"]:
        # The worker reports findings for a page that has changed since, and adds none of them as flags.
        print(f"  would add no flag while the page differs; proposed for the page as investigated ({len(flags)}):")
    else:
        print(f"  would add {len(flags)} unrated flag(s) to the review bar"
              " (before dropping any that repeat a flag already on the review):")
    for f in flags:
        print(f"    [{f.get('key') or 'page'}] {f.get('finding')}: {f['reason']}\n      fix: {f.get('fix')}"
              f"{cited(f['research'].get('sources'))}")
        # The exact timeline entry an editor would be shown to approve, or why Fix could add none.
        if f.get("step"):
            step = f["step"]
            print(f"      entry shown for approval: {step.get('date')} · {step.get('label')} · {step.get('title')} (item {step.get('item')})"
                  + (f"\n        “{step['quote']}”" if step.get("quote") else "")
                  + (f"\n        why this item: {step['proof']}" if step.get("proof") else ""))
        elif f.get("noStep"):
            print(f"      no entry Fix can add: {f['noStep']}")
    apart = [f for f in report.get("findings") or [] if not f.get("flagged")]
    if apart:
        print(f"  found, not proposed for this page ({len(apart)}):")
    for f in apart:
        why = f.get("elsewhere") or f.get("shown") or f.get("observed")
        elsewhere = f"\n      {why}" if why else ""
        print(f"    [{f.get('key') or 'page'}] {f.get('kind')}: {f.get('detail')}{elsewhere}{cited(f.get('sources'))}")
    if report.get("gaps"):
        print("  not finished:\n" + "\n".join(f"    - {gap}" for gap in report["gaps"]))
    if output:
        # Everything the worker would keep: the snapshot, every lookup, the flags and the report.
        with open(os.open(output, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as out:
            json.dump(data, out, indent=2)
        print(f"  full result: {output}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
