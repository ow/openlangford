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
    assert read_page("/matters/one", shadow_digest=digest) == response
    env = process.call_args.kwargs["env"]
    assert env["OPENAI_API_KEY"] == "" and env["PYTHON_DOTENV_DISABLED"] == "1"
    assert "SUPABASE_SECRET_KEY" not in env and "DATABASE_URL" not in env
    assert "VITE_SUPABASE_PUBLISHABLE_DEFAULT_KEY" in env
    with pytest.raises(ValueError, match="did not match"):
        read_page("/matters/one", shadow_digest="c" * 64)
    with pytest.raises(ValueError, match="Invalid shadow"):
        read_page("/meetings/one", shadow_digest=digest)


def test_shadow_never_updates_review(monkeypatch):
    from pipeline.ai import page_check as check
    path = "/matters/one"
    mock = MagicMock()
    cur = mock.cursor.return_value.__enter__.return_value
    cur.fetchone.side_effect = [None, ("a" * 64,), ("1", None), (1,)]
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
