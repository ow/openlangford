"""Exercise the real claim function, partial indexes and retry transaction.

The pipeline CI provides a disposable server through LEDGER_TEST_DATABASE_URL.
Use an isolated database (not the existing app's tables).
"""
import os
from pathlib import Path
import re
from uuid import uuid4

import psycopg2
import pytest
from psycopg2.extras import Json, RealDictCursor

from pipeline.ai import page_check

MIGRATIONS = Path(__file__).resolve().parents[4] / "supabase/migrations"


@pytest.fixture
def queue_db():
    url = os.environ.get("LEDGER_TEST_DATABASE_URL")
    if not url:
        pytest.skip("disposable PostgreSQL not configured")
    name = "check_test_" + uuid4().hex
    admin = psycopg2.connect(url)
    admin.autocommit = True
    with admin.cursor() as cur:
        cur.execute(f"create database {name}")
    db = psycopg2.connect(re.sub(r"/[^/?]*(\?|$)", f"/{name}\\1", url, count=1))
    try:
        baseline = (MIGRATIONS / "20261107000000_baseline.sql").read_text()
        with db.cursor() as cur:
            for table in ("pipeline_jobs", "page_reviews", "properties"):
                cur.execute(re.search(rf"^CREATE TABLE public\.{table} \(.*?^\);", baseline, re.S | re.M).group(0))
            cur.execute("alter table pipeline_jobs add primary key (id)")
            cur.execute("alter table page_reviews add primary key(path)")
            cur.execute("alter table properties add primary key(id)")
            cur.execute(re.search(r"CREATE FUNCTION public\.claim_next_pipeline_job.*?\$\$;", baseline, re.S).group(0))
            prior = (MIGRATIONS / "20261231212500_private_staff_inference.sql").read_text()
            cur.execute(re.search(r"create unique index pipeline_one_live_page_check.*?;", prior, re.S).group(0))
            cur.execute((MIGRATIONS / "20270101023000_property_check_successors.sql").read_text())
            runs = (MIGRATIONS / "20261231235500_private_review_runs.sql").read_text()
            cur.execute("create schema langford_inference")
            cur.execute(re.search(r"create table langford_inference\.review_runs \(.*?^\);", runs, re.S | re.M).group(0))
            cur.execute(re.search(r"create unique index pipeline_one_matter_investigation.*?;", runs, re.S).group(0))
            cur.execute((MIGRATIONS / "20270102010000_matter_check_investigation.sql").read_text())
            cur.execute("insert into properties(id,slug,address,civic_number,street,meta) values (735,'west','2895 West','2895','West',%s)",
                        (Json({"summary":"A lead"}),))
        db.commit()
        yield db
    finally:
        db.close()
        with admin.cursor() as cur:
            cur.execute(f"drop database {name} with (force)")
        admin.close()


def add(cur, id, kind, args, priority=10):
    cur.execute("""insert into pipeline_jobs(id,municipality_id,job_type,args,priority,max_attempts)
                   values(%s,1,%s,%s,%s,2) on conflict do nothing returning id""",
                (id, kind, Json(args), priority))
    return cur.fetchone()


def claim(cur, worker="studio", kind="check_page"):
    cur.execute("select * from claim_next_pipeline_job(%s,ARRAY[%s])", (worker, kind))
    return cur.fetchone()


def test_dependencies_and_successor_preserve_worker_capacity(queue_db, monkeypatch):
    path = "/properties/west"
    db = queue_db
    with db.cursor(cursor_factory=RealDictCursor) as cur:
        add(cur, 1, "property_lead", {"property_id":735})
        add(cur, 2, "check_page", {"path":path}, 20)
        add(cur, 3, "check_page", {"path":"/properties/other"})
        assert claim(cur)["id"] == 3  # pending lead on west doesn't block another address
        assert add(cur, 4, "check_page", {"path":"/properties/other"})["id"] == 4
        assert add(cur, 5, "check_page", {"path":"/properties/other"}) is None
        assert claim(cur) is None  # successor waits for its predecessor too
        cur.execute("update pipeline_jobs set status='succeeded' where id=1")
        cur.execute("insert into page_reviews(path,kind,status) values(%s,'properties','fixing')", (path,))
        assert claim(cur) is None
        cur.execute("update page_reviews set status='fixed' where path=%s", (path,))
        prior = claim(cur)
        assert prior["id"] == 2
        assert tuple(page_check.property_input(cur, "west", lock=True).values()) == (735, "A lead", False)
        assert add(cur, 6, "check_page", {"path":path})["id"] == 6
    db.commit()

    # Another worker can claim neither queued successor until the incumbent
    # finishes. Release an obsolete running lease in the actual database.
    with psycopg2.connect(db.dsn) as connection:
        with connection.cursor(cursor_factory=RealDictCursor) as cur:
            assert claim(cur,"another") is None
    monkeypatch.setattr(page_check, "connect", lambda: psycopg2.connect(db.dsn))
    assert page_check.release_retry(prior,"Address changed while checking") == "cancelled"

    with db.cursor(cursor_factory=RealDictCursor) as cur:
        assert claim(cur)["id"] == 6
        cur.execute("update pipeline_jobs set status='succeeded' where id in (3,6)")
        assert claim(cur)["id"] == 4
        add(cur, 7, "check_page", {"path":"/matters/road"})
        assert claim(cur)["id"] == 7
        assert add(cur, 8, "check_page", {"path":"/matters/road"}) is None  # pre-existing coalescing
    db.commit()


def test_claimed_check_releases_if_lead_enqueued_after_claim(queue_db, monkeypatch):
    db=queue_db
    path="/properties/west"
    with db.cursor(cursor_factory=RealDictCursor) as cur:
        add(cur,1,"check_page",{"path":path})
        job=claim(cur)
        add(cur,2,"property_lead",{"property_id":735})
    db.commit()
    monkeypatch.setattr(page_check,"connect",lambda:psycopg2.connect(db.dsn))
    with pytest.raises(page_check.ReviewRetry) as exc:
        page_check.address_input("west")
    assert exc.value.waiting
    assert page_check.release_retry(job,str(exc.value),waiting=True)=="queued"
    with db.cursor(cursor_factory=RealDictCursor) as cur:
        cur.execute("select attempt_count from pipeline_jobs where id=1")
        assert cur.fetchone()["attempt_count"]==0
        assert claim(cur) is None
        cur.execute("update pipeline_jobs set status='succeeded' where id=2")
        resumed=claim(cur)
        assert resumed["id"]==1 and resumed["attempt_count"]==1
    db.commit()


def test_check_then_investigation_through_the_real_queue_and_review_row(queue_db, monkeypatch):
    """Toolbar Check on a topic, as the two Studio consumers see it: the check saves and queues one investigation,
    which waits its turn, then adds its findings to the same review without touching what staff did meanwhile."""
    db, path = queue_db, "/matters/road"
    monkeypatch.setattr(page_check, "connect", lambda: psycopg2.connect(db.dsn))
    checked = dict.fromkeys(page_check.FIELDS)
    checked.update(kind="matters", title="Road", ai_flags=[], ai_rated_history=[], ai_summary="A summary.", ai_entries=2,
                   ai_model=page_check.MODEL, digest="a" * 64, trace={}, snapshot='{"page":{},"matter":1}')

    def cursor():
        return db.cursor(cursor_factory=RealDictCursor)

    with cursor() as cur:  # the fixture copies the table without its id default
        cur.execute("create sequence job_ids start 1000; alter table pipeline_jobs alter column id set default nextval('job_ids')")
    db.commit()

    def run_check(id, priority=10):
        with cursor() as cur:
            add(cur, id, "check_page", {"path": path}, priority)
            job = claim(cur)
        db.commit()
        monkeypatch.setattr(page_check, "read_page", lambda p, capture=False: dict(checked) if capture else None)
        result = page_check.run(job)
        with cursor() as cur:
            cur.execute("update pipeline_jobs set status='succeeded', locked_by=null where id=%s", (id,))
        db.commit()
        return result

    assert run_check(1)["flags"] == 0
    with cursor() as cur:
        cur.execute("select ai_investigation, ai_checked_at from page_reviews where path=%s", (path,))
        review = cur.fetchone()
        assert review["ai_investigation"]["status"] == "queued" and review["ai_investigation"]["job"] == 1
        cur.execute("select id, priority, status, args from pipeline_jobs where job_type='investigate_matter'")
        first = cur.fetchone()
        assert first["priority"] == -5 and first["args"] == {"path": path, "quick_job": 1} and first["status"] == "queued"
        # It waits in the queue, unclaimed, while a check, fix or search is waiting or running.
        add(cur, 50, "fix_page", {"path": "/matters/other"})
        assert claim(cur, kind="investigate_matter") is None
        cur.execute("update pipeline_jobs set status='running' where id=50")
        assert claim(cur, kind="investigate_matter") is None
        cur.execute("update pipeline_jobs set status='succeeded' where id=50")
    db.commit()

    # Check again before it started: only the newest check is investigated.
    run_check(2)
    with cursor() as cur:
        cur.execute("select status, args->>'quick_job' as parent from pipeline_jobs where job_type='investigate_matter' order by id")
        assert [(r["status"], r["parent"]) for r in cur.fetchall()] == [("cancelled", "1"), ("queued", "2")]
        # Staff rate nothing yet but leave a note and a staff issue while it runs.
        issue = {"key": None, "problem": "editor_issue", "reason": "Name the applicant", "excerpt": "Road", "verdict": "agree", "note": "Name the applicant"}
        cur.execute("update page_reviews set ai_flags=%s, internal_note='Ask planning' where path=%s", (Json([issue]), path))
        job = claim(cur, kind="investigate_matter")
        assert job["args"]["quick_job"] == 2
    db.commit()

    found = {"key": None, "problem": "page_issue", "source": "investigation", "finding": "stale_status", "verdict": None,
             "excerpt": "One step from final approval.", "reason": "Council adopted the bylaw.", "fix": "Update the status.",
             "research": {"verdict": "supported", "verified": False, "ref": "item:3802", "quote": "That Council adopt Bylaw No. 3011."}}
    result = {"digest": "a" * 64, "trace": {}, "shadow": {"status": "incomplete"}, "stale": False, "flags": [found],
              "report": {"version": 1, "status": "incomplete", "digest": "a" * 64, "gaps": ["One lead was not followed to the end: x"]}}
    seen = {}
    monkeypatch.setattr(page_check, "read_page", lambda p, **kw: seen.update(kw) or result)
    assert page_check.run(job) == {"model": page_check.MODEL, "investigation": True, "status": "incomplete", "added": 1}
    assert seen == {"investigation_digest": "a" * 64, "snapshot": '{"page":{},"matter":1}'}
    with cursor() as cur:
        cur.execute("select * from page_reviews where path=%s", (path,))
        review = cur.fetchone()
        assert review["ai_flags"] == [issue, found]
        assert review["internal_note"] == "Ask planning" and review["status"] is None and review["reviewed_at"] is None
        report = review["ai_investigation"]
        assert report["status"] == "incomplete" and report["added"] == 1 and report["job"] == 2 and report["finished_at"]
        cur.execute("select shadow_of, shadow_result->>'status' as status from langford_inference.review_runs where job_id=%s", (job["id"],))
        assert cur.fetchone() == {"shadow_of": 2, "status": "incomplete"}
    db.commit()
    # A crashed worker's retry of the same job finds its saved result and writes nothing twice.
    assert page_check.run(job) == {"model": page_check.MODEL, "saved": True}
