from unittest.mock import MagicMock

import pytest

from pipeline.ai.page_check import FIELDS, read_page, save


@pytest.mark.parametrize("path", ["//example.com", "/meetings/../admin", "/meetings/..", "https://example.com", "/api/search"])
def test_reject_remote_and_non_review_paths(path):
    with pytest.raises(ValueError):
        read_page(path)


@pytest.mark.parametrize("version", [None, "987"])
def test_newer_staff_write_wins(version):
    cursor = MagicMock(rowcount=0)
    with pytest.raises(RuntimeError, match="changed"):
        save(cursor, "/meetings/example", version, dict.fromkeys(FIELDS))
    sql, args = cursor.execute.call_args.args
    assert ("on conflict(path) do nothing" if version is None else "xmin::text=%s") in sql
    assert "reviewed_by" not in sql and "internal_note" not in sql


def test_shadow_has_no_staff_key_or_public_writes(monkeypatch):
    import json
    from pipeline.ai import page_check as check
    for k in ("SUPABASE_SECRET_KEY", "VITE_SUPABASE_PUBLISHABLE_DEFAULT_KEY", "SUPABASE_URL"):
        monkeypatch.setenv(k, k)
    monkeypatch.setenv("STAFF_GLIMMER_MODEL", check.MODEL)
    monkeypatch.setattr(check, "watch_priority", lambda *_: None)
    digest = "b" * 64
    response = {"shadow": {"status": "complete"}, "digest": digest, "trace": {}, "ai_model": check.MODEL}
    process = MagicMock(return_value=MagicMock(returncode=0, stdout=json.dumps(response)))
    monkeypatch.setattr(check.subprocess, "run", process)
    assert read_page("/matters/one", shadow_digest=digest, snapshot="{}") == response
    assert process.call_args.kwargs["input"] == b"{}"
    env = process.call_args.kwargs["env"]
    assert env["OPENAI_API_KEY"] == "" and env["PYTHON_DOTENV_DISABLED"] == "1"
    assert "SUPABASE_SECRET_KEY" not in env and "DATABASE_URL" not in env
    assert "VITE_SUPABASE_PUBLISHABLE_DEFAULT_KEY" in env
    with pytest.raises(ValueError, match="did not match"):
        read_page("/matters/one", shadow_digest="c" * 64, snapshot="{}")
    with pytest.raises(ValueError, match="Invalid shadow"):
        read_page("/meetings/one", shadow_digest=digest, snapshot="{}")


def test_shadow_never_updates_review(monkeypatch):
    from pipeline.ai import page_check as check
    path = "/matters/one"
    mock = MagicMock()
    cur = mock.cursor.return_value.__enter__.return_value
    cur.fetchone.side_effect = [None, ("a" * 64, "{}"), (1,)]
    cur.rowcount = 1
    monkeypatch.setattr(check, "connect", lambda: mock)
    monkeypatch.setattr(check, "read_page", lambda *args, **kwargs: {
        "digest": "a" * 64, "trace": {}, "shadow": {"status": "incomplete"}})
    result = check.run({"id": 2, "job_type": "investigate_matter", "locked_by": "worker",
                        "attempt_count": 1, "args": {"quick_job": 1, "path": path}})
    assert result["shadow"] and result["status"] == "incomplete"
    sql = " ".join(call.args[0].lower() for call in cur.execute.call_args_list)
    assert "insert into langford_inference.review_runs" in sql
    assert "update public.page_reviews" not in sql and "insert into public.page_reviews" not in sql


def test_local_missing_search_does_not_fall_back_to_remote(monkeypatch):
    from pipeline.ingestion import matter_names
    monkeypatch.setenv("REVIEW_AI_PROVIDER", "openai")
    with pytest.raises(RuntimeError, match="local review model"):
        matter_names.suggest_links(42, local_only=True)


def test_shadow_failure_is_counted_and_uses_snapshot_even_after_staff_edits(monkeypatch):
    import subprocess
    from pipeline.ai import page_check as check
    cur = MagicMock(rowcount=1)
    db = MagicMock()
    db.cursor.return_value.__enter__.return_value = cur
    cur.fetchone.side_effect = [None, ("b"*64, '{"page":"original","matter":1}'), (1,)]
    monkeypatch.setattr(check, "connect", lambda: db)
    read = MagicMock(side_effect=subprocess.TimeoutExpired("node", 1800))
    monkeypatch.setattr(check, "read_page", read)
    result = check.run({"id": 2, "job_type": "investigate_matter", "locked_by": "worker",
                        "attempt_count": 1, "args": {"quick_job": 1, "path": "/matters/one"}})
    read.assert_called_once_with("/matters/one", shadow_digest="b"*64, snapshot='{"page":"original","matter":1}')
    assert result["status"] == "incomplete"
    assert not any("public.page_reviews" in s.args[0] for s in cur.execute.call_args_list)
    saved = next(s for s in cur.execute.call_args_list if "insert into langford_inference.review_runs" in s.args[0])
    assert saved.args[1][4].adapted["kind"] == "TimeoutExpired"
    assert saved.args[1][6].adapted["findings"] == []


def test_pooled_read_only_save_retries_without_repeating_inference(monkeypatch):
    from psycopg2.errors import ReadOnlySqlTransaction
    from pipeline.ai import page_check as check

    source, lead, stale, fresh = MagicMock(), MagicMock(), MagicMock(), MagicMock()
    lead.cursor.return_value.__enter__.return_value.fetchone.return_value = (735, "Current lead", False)
    source.cursor.return_value.__enter__.return_value.fetchone.side_effect = [None, None]
    first = stale.cursor.return_value.__enter__.return_value
    first.execute.side_effect = [None, ReadOnlySqlTransaction()]
    second = fresh.cursor.return_value.__enter__.return_value
    second.fetchone.side_effect = [(1,), (735, "Current lead", False)]
    second.rowcount = 1
    monkeypatch.setattr(check, "connect", MagicMock(side_effect=[source, lead, stale, fresh]))
    data = dict.fromkeys(FIELDS)
    data.update(digest="a" * 64, trace={}, ai_entries=1, ai_flags=[])
    read = MagicMock(return_value=data)
    monkeypatch.setattr(check, "read_page", read)
    result = check.run({"id": 3, "job_type": "check_page", "locked_by": "worker",
                        "attempt_count": 1, "args": {"path": "/properties/example"}})
    assert result["entries"] == 1
    read.assert_called_once()
    for cur in (first, second):
        assert cur.execute.call_args_list[0].args[0] == "SET TRANSACTION READ WRITE"
        assert "for update" in cur.execute.call_args_list[1].args[0]
    stale.rollback.assert_called_once()
    stale.commit.assert_not_called()
    fresh.commit.assert_called_once()
    sql = " ".join(call.args[0].lower() for call in second.execute.call_args_list)
    assert "insert into langford_inference.review_runs" in sql
    assert "insert into public.page_reviews" in sql


def test_pending_lead_releases_worker_without_running_model(monkeypatch):
    from pipeline.ai import page_check as check
    db = MagicMock()
    cur = db.cursor.return_value.__enter__.return_value
    cur.fetchone.side_effect = [None, None, (735, "Old", True)]
    monkeypatch.setattr(check, "connect", lambda: db)
    read = MagicMock()
    monkeypatch.setattr(check, "read_page", read)
    with pytest.raises(check.ReviewRetry, match="Waiting for address lead") as e:
        check.run({"id": 3, "job_type": "check_page", "locked_by": "worker",
                   "attempt_count": 1, "args": {"path": "/properties/2895-west-shore-parkway"}})
    assert e.value.waiting
    read.assert_not_called()
    db.commit.assert_not_called()


def test_never_saves_superseded_address(monkeypatch):
    from pipeline.ai import page_check as check
    db = MagicMock()
    cur = db.cursor.return_value.__enter__.return_value
    cur.fetchone.side_effect = [None, None, (735, "Current", False),
                                (1,), (735, "A newer revision", False)]
    monkeypatch.setattr(check, "connect", lambda: db)
    read = MagicMock(return_value={"digest": "a" * 64})
    monkeypatch.setattr(check, "read_page", read)
    with pytest.raises(check.ReviewRetry, match="Address changed"):
        check.run({"id": 3, "job_type": "check_page", "locked_by": "worker",
                   "attempt_count": 1, "args": {"path": "/properties/2895-west-shore-parkway"}})
    read.assert_called_once()
    assert "for share" in cur.execute.call_args.args[0]
    assert not any("insert into" in s.args[0].lower() for s in cur.execute.call_args_list)
    db.commit.assert_not_called()


@pytest.mark.parametrize("tries,successor,waiting,want,attempts", [
    (1, True, False, "cancelled", 1),
    (1, False, False, "queued", 1),
    (2, True, False, "cancelled", 2),
    (2, False, False, "failed", 2),
    (2, False, True, "queued", 1),
])
def test_retry_preserves_successor_or_requeues_current_lease(monkeypatch, tries, successor, waiting, want, attempts):
    from pipeline.ai import page_check as check
    db = MagicMock()
    cur = db.cursor.return_value.__enter__.return_value
    cur.fetchone.side_effect = [(tries, 2), (1,) if successor else None]
    monkeypatch.setattr(check, "connect", lambda: db)
    job = {"id": 3, "locked_by": "worker", "attempt_count": tries,
           "args": {"path": "/properties/2895-west-shore-parkway"}}
    assert check.release_retry(job, "Input changed", waiting=waiting) == want
    assert "for update" in cur.execute.call_args_list[1].args[0]
    assert cur.execute.call_args.args[1] == (want, want, "Input changed", attempts, 3)
    db.commit.assert_called_once()


def test_retry_cannot_release_newer_lease(monkeypatch):
    from pipeline.ai import page_check as check
    db = MagicMock()
    cur = db.cursor.return_value.__enter__.return_value
    cur.fetchone.return_value = None
    monkeypatch.setattr(check, "connect", lambda: db)
    assert check.release_retry({"id":3,"locked_by":"old","attempt_count":1,
                               "args":{"path":"/properties/example"}}, "Input changed") == "lease_lost"
    assert not any(s.args[0].lstrip().lower().startswith("update") for s in cur.execute.call_args_list)


def test_retry_rechecks_committed_successor_if_insert_races_requeue(monkeypatch):
    from psycopg2.errors import UniqueViolation
    from pipeline.ai import page_check as check
    a,b=MagicMock(),MagicMock()
    first=a.cursor.return_value.__enter__.return_value
    second=b.cursor.return_value.__enter__.return_value
    first.fetchone.side_effect=[(1,2),None]
    first.execute.side_effect=[None,None,None,UniqueViolation()]
    second.fetchone.side_effect=[(1,2),(1,)]
    monkeypatch.setattr(check,"connect",MagicMock(side_effect=[a,b]))
    job={"id":3,"locked_by":"worker","attempt_count":1,"args":{"path":"/properties/example"}}
    assert check.release_retry(job,"Address changed")=="cancelled"
    a.rollback.assert_called_once()
    a.commit.assert_not_called()
    b.commit.assert_called_once()


def test_stale_check_heartbeat_and_finish_cannot_modify_newer_lease():
    from worker import finish_job, heartbeat_job
    db=MagicMock()
    q=db.table.return_value.update.return_value
    q.eq.return_value=q
    lease={"locked_by":"old","attempt_count":1}
    heartbeat_job(db,3,lease=lease)
    assert [call.args for call in q.eq.call_args_list]==[
        ("id",3),("status","running"),("locked_by","old"),("attempt_count",1)]
    q.reset_mock()
    finish_job(db,3,"failed",lease=lease)
    assert [call.args for call in q.eq.call_args_list]==[
        ("id",3),("status","running"),("locked_by","old"),("attempt_count",1)]
