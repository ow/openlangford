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


def finding(**over):
    flag = {"key": None, "problem": "page_issue", "source": "investigation", "finding": "stale_status", "verdict": None,
            "excerpt": "One step from final approval.", "reason": "Council adopted the bylaw.", "fix": "Update the status.",
            "research": {"verdict": "supported", "verified": False, "ref": "item:3802", "quote": "That Council adopt Bylaw No. 3011.",
                         "sources": [{"date": "2022-04-19", "ref": "item:3802", "quote": "That Council adopt Bylaw No. 3011."}]}}
    return {**flag, **over}


def investigated(flags=(), status="complete", stale=False, digest="b" * 64):
    return {"shadow": {"status": status}, "digest": digest, "trace": {}, "ai_model": "muse-glimmer-1.5:latest",
            "stale": stale, "flags": list(flags), "report": {"version": 1, "status": status, "digest": digest}}


def test_investigator_has_no_staff_key_and_only_proposes(monkeypatch):
    import json
    from pipeline.ai import page_check as check
    for k in ("SUPABASE_SECRET_KEY", "VITE_SUPABASE_PUBLISHABLE_DEFAULT_KEY", "SUPABASE_URL"):
        monkeypatch.setenv(k, k)
    monkeypatch.setenv("STAFF_GLIMMER_MODEL", check.MODEL)
    monkeypatch.setenv("REVIEW_ORIGIN", "https://elsewhere.example")
    monkeypatch.setattr(check, "watch_priority", lambda *_: None)
    digest = "b" * 64
    response = investigated([finding()])
    process = MagicMock(return_value=MagicMock(returncode=0, stdout=json.dumps(response)))
    monkeypatch.setattr(check.subprocess, "run", process)
    assert read_page("/matters/one", investigation_digest=digest, snapshot="{}") == response
    assert process.call_args.args[0][-2:] == ["--investigate", digest]
    assert process.call_args.kwargs["input"] == b"{}"
    env = process.call_args.kwargs["env"]
    assert env["OPENAI_API_KEY"] == "" and env["PYTHON_DOTENV_DISABLED"] == "1"
    assert "SUPABASE_SECRET_KEY" not in env and "DATABASE_URL" not in env
    assert "VITE_SUPABASE_PUBLISHABLE_DEFAULT_KEY" in env
    assert "REVIEW_ORIGIN" not in env  # only a loopback origin is ever passed on
    with pytest.raises(ValueError, match="did not match"):
        read_page("/matters/one", investigation_digest="c" * 64, snapshot="{}")
    with pytest.raises(ValueError, match="Invalid investigation"):
        read_page("/meetings/one", investigation_digest=digest, snapshot="{}")
    # A finding that arrives rated, fixed, verified or without its evidence is not a proposal: the whole result is refused.
    for bad in (finding(verdict="agree"), finding(fixed=True), finding(source=None), finding(research=None),
                finding(research={"verified": True, "ref": "item:1"}), finding(research={"verified": False})):
        process.return_value.stdout = json.dumps(investigated([bad]))
        with pytest.raises(ValueError, match="did not match"):
            read_page("/matters/one", investigation_digest=digest, snapshot="{}")
    process.return_value.stdout = json.dumps({**investigated(), "report": {"status": "verified"}})
    with pytest.raises(ValueError, match="did not match"):
        read_page("/matters/one", investigation_digest=digest, snapshot="{}")


def run_investigation(monkeypatch, review, data=None, error=None, history=None):
    """Runs an investigate_matter job against a mocked row. `review` is (ai_flags, status, ai_investigation)."""
    from pipeline.ai import page_check as check
    cur = MagicMock(rowcount=1)
    db = MagicMock()
    db.cursor.return_value.__enter__.return_value = cur
    row = None if review is None else (review[0], history, review[1], review[2])
    cur.fetchone.side_effect = [None, ("b" * 64, '{"page":"original","matter":1}'), (1,), row]
    monkeypatch.setattr(check, "connect", lambda: db)
    read = MagicMock(side_effect=error) if error else MagicMock(return_value=data)
    monkeypatch.setattr(check, "read_page", read)
    result = check.run({"id": 2, "job_type": "investigate_matter", "locked_by": "worker",
                        "attempt_count": 1, "args": {"quick_job": 1, "path": "/matters/one"}})
    read.assert_called_once_with("/matters/one", investigation_digest="b" * 64, snapshot='{"page":"original","matter":1}')
    updates = [c for c in cur.execute.call_args_list if c.args[0].startswith("update public.page_reviews")]
    return result, updates, cur


QUEUED = {"version": 1, "status": "queued", "job": 1, "digest": "b" * 64, "queued_at": "2027-01-01T00:00:00+00:00"}


def test_investigation_appends_unrated_findings_and_keeps_every_staff_decision(monkeypatch):
    rated = {"key": "agenda-5", "problem": "generic_text", "reason": "Vague", "excerpt": "x", "verdict": "agree", "note": "Say what passed"}
    result, updates, cur = run_investigation(monkeypatch, ([rated], None, QUEUED), investigated([finding()], status="incomplete"))
    assert result == {"model": "muse-glimmer-1.5:latest", "investigation": True, "status": "incomplete", "added": 1}
    assert len(updates) == 1
    sql, (flags, report, path) = updates[0].args
    # Only the flag list and the report are written: no status, rating, note or reviewer.
    assert sql == "update public.page_reviews set ai_flags=%s, ai_investigation=%s where path=%s" and path == "/matters/one"
    assert flags.adapted == [rated, finding()]
    assert report.adapted["status"] == "incomplete" and report.adapted["added"] == 1 and report.adapted["job"] == 1
    assert report.adapted["queued_at"] == QUEUED["queued_at"] and report.adapted["finished_at"]
    assert "for update" in next(c.args[0] for c in cur.execute.call_args_list if "ai_investigation" in c.args[0] and "select" in c.args[0])


def test_investigation_does_not_repeat_a_finding_or_ask_again_after_a_no(monkeypatch):
    agreed = finding(verdict="agree")
    result, updates, _ = run_investigation(monkeypatch, ([agreed], None, QUEUED), investigated([finding(), finding(key="agenda-9", excerpt="y")]),
                                           history=[finding(key="agenda-9", excerpt="y", verdict="disagree")])
    flags = updates[0].args[1][0].adapted
    assert result["added"] == 1
    assert flags == [agreed, finding(key="agenda-9", excerpt="y", verdict="disagree")]


def test_an_entry_the_reader_already_flagged_as_another_story_is_not_flagged_twice(monkeypatch):
    reader = {"key": "agenda-9", "problem": "different_story", "reason": "About another society", "excerpt": "y", "verdict": None}
    same = finding(key="agenda-9", excerpt="y", problem="different_story", finding="different_subject")
    other = finding(key="agenda-5", problem="different_story", finding="different_subject")
    result, updates, _ = run_investigation(monkeypatch, ([reader], None, QUEUED), investigated([same, other, finding(key="agenda-9", excerpt="y")]))
    # The other entry, and a different kind of finding on the same entry, are still proposed.
    assert result["added"] == 2
    assert updates[0].args[1][0].adapted == [reader, other, finding(key="agenda-9", excerpt="y")]
    # Once staff said the reader was wrong, or the entry's flag is settled, sourced evidence is new information.
    for settled in ({"verdict": "disagree"}, {"fixed": True}, {"setAside": True}):
        result, updates, _ = run_investigation(monkeypatch, ([{**reader, **settled}], None, QUEUED), investigated([same]))
        assert result["added"] == 1 and updates[0].args[1][0].adapted == [{**reader, **settled}, same]


@pytest.mark.parametrize("stale,status", [(True, None), (False, "fixing")])
def test_findings_for_a_page_that_changed_or_is_being_fixed_are_reported_not_added(monkeypatch, stale, status):
    result, updates, _ = run_investigation(monkeypatch, ([], status, QUEUED), investigated([finding()], stale=stale))
    assert result["status"] == "stale" and result["added"] == 0
    flags, report, _ = updates[0].args[1]
    assert flags.adapted == [] and report.adapted["status"] == "stale" and report.adapted["added"] == 0


@pytest.mark.parametrize("review", [
    None,
    ([], None, None),
    ([], None, {**QUEUED, "job": 7}),            # a newer check owns the review
    ([], None, {**QUEUED, "status": "complete"}),  # already answered
])
def test_an_investigation_of_a_replaced_check_changes_nothing(monkeypatch, review):
    result, updates, cur = run_investigation(monkeypatch, review, investigated([finding()]))
    assert result["status"] == "superseded" and updates == []
    assert any("insert into langford_inference.review_runs" in c.args[0] for c in cur.execute.call_args_list)


def test_a_timed_out_investigation_is_saved_as_failed_with_its_reason(monkeypatch):
    import subprocess
    result, updates, cur = run_investigation(monkeypatch, ([], None, QUEUED), error=subprocess.TimeoutExpired("node", 1800))
    assert result["status"] == "failed" and result["added"] == 0
    flags, report, _ = updates[0].args[1]
    assert flags.adapted == []
    assert report.adapted["status"] == "failed" and report.adapted["gaps"] == ["It ran past the Studio's 30-minute limit and was stopped."]
    saved = next(s for s in cur.execute.call_args_list if "insert into langford_inference.review_runs" in s.args[0])
    assert saved.args[1][4].adapted["kind"] == "TimeoutExpired"
    assert saved.args[1][6].adapted["findings"] == []


def unsaved_run(monkeypatch, snapshot_code=0, investigate_code=0, stale=False, argv=(), flags=None):
    """Runs the read-only command with the runner mocked. Returns (exit code, the runner's calls)."""
    import json
    from pipeline.ai import page_check as check
    # Everything a shell on the Studio may hold. None of it may reach the runner.
    for k in ("SUPABASE_SECRET_KEY", "DATABASE_URL", "OPENAI_API_KEY"):
        monkeypatch.setenv(k, "staff-only")
    for k, v in (("SUPABASE_URL", "https://other.example"), ("VITE_SUPABASE_PUBLISHABLE_DEFAULT_KEY", "from-env"),
                 ("REVIEW_ORIGIN", "http://127.0.0.1:5173"), ("STAFF_GLIMMER_MODEL", "")):
        monkeypatch.setenv(k, v)
    monkeypatch.setattr(check, "connect", MagicMock(side_effect=AssertionError("no database connection")))
    monkeypatch.setattr(check, "watch_priority", MagicMock())
    digest = "b" * 64
    snapshot = json.dumps({"page": {"heading": "One"}, "matter": 1})
    calls = []

    def process(cmd, **kwargs):
        if cmd[0] != "node":
            return MagicMock(returncode=0)  # building the runner
        calls.append((cmd, kwargs))
        if "--snapshot" in cmd:
            out = {"snapshot": snapshot, "digest": digest, "trace": {}, "ai_model": check.MODEL}
            return MagicMock(returncode=snapshot_code, stdout=json.dumps(out), stderr=b"noise\nCould not load the public page.")
        return MagicMock(returncode=investigate_code, stderr=b"Local page inference failed",
                         stdout=json.dumps({**investigated(flags or [finding()], stale=stale), "report": {
                             "version": 1, "status": "complete", "digest": digest, "counts": {"searches": 2, "reads": 2},
                             "findings": [{"key": None, "kind": "stale_status", "detail": "Council adopted the bylaw.", "flagged": True},
                                          {"key": None, "kind": "missing_outcome", "detail": "Council adopted Bylaw No. 3027.",
                                           "elsewhere": "This decision is on Bylaw 3027.", "sources": []}]}}))

    monkeypatch.setattr(check.subprocess, "run", process)
    return check.main(["/matters/one", *argv]), calls


def test_the_read_only_run_uses_the_worker_runner_with_the_public_key_and_touches_no_database(monkeypatch, capsys):
    import tomllib
    from pipeline.ai import page_check as check
    code, calls = unsaved_run(monkeypatch)
    assert code == 0
    check.connect.assert_not_called()
    check.watch_priority.assert_not_called()
    (first, snap), (second, investigate) = calls
    # Its own build of the same runner: the snapshot a check would keep, then the investigation of exactly that page.
    assert first[1].endswith(check.UNSAVED_RUNNER) and first[2:] == ["/matters/one", "--snapshot"]
    assert second[1] == first[1] and second[2:] == ["/matters/one", "--investigate", "b" * 64]
    assert investigate["input"] == b'{"page": {"heading": "One"}, "matter": 1}' and snap["input"] is None
    public = tomllib.loads((check.WEB / "wrangler.toml").read_text())["vars"]
    for env in (snap["env"], investigate["env"]):
        # The site's public settings, whatever the shell holds, and the public origin.
        assert env["SUPABASE_URL"] == public["VITE_SUPABASE_URL"]
        assert env["VITE_SUPABASE_PUBLISHABLE_DEFAULT_KEY"] == public["VITE_SUPABASE_PUBLISHABLE_DEFAULT_KEY"]
        assert env["OPENAI_API_KEY"] == "" and "staff-only" not in env.values()
        assert not {"SUPABASE_SECRET_KEY", "DATABASE_URL", "REVIEW_ORIGIN", "REVIEW_PAUSE_FILE"} & set(env)
    said = capsys.readouterr().out
    assert "https://openlangford.ca/matters/one" in said and "nothing is saved" in said
    assert "would add 1 unrated flag(s)" in said and "stale_status: Council adopted the bylaw." in said
    assert "2022-04-19 item:3802" in said
    assert "not proposed for this page (1)" in said and "This decision is on Bylaw 3027." in said


def test_the_read_only_run_prints_the_entry_an_editor_would_be_shown_to_approve(monkeypatch, capsys):
    step = {"item": 3802, "date": "2022-04-19", "label": "Discussed in another item", "title": "Bylaws for adoption",
            "quote": "That Council adopt Bylaw No. 3011.", "proof": "The quoted minutes hold the motion recorded under this item (motion:3802)."}
    missing = {"finding": "missing_outcome", "reason": "The timeline has no entry for this decision."}
    unplaced = "The quoted passage covers the motions of 2 agenda items, so which item to add is left for a person."
    code, _ = unsaved_run(monkeypatch, flags=[finding(**missing, step=step), finding(**missing, noStep=unplaced)])
    said = capsys.readouterr().out
    assert code == 0 and "would add 2 unrated flag(s)" in said
    assert "entry shown for approval: 2022-04-19 · Discussed in another item · Bylaws for adoption (item 3802)" in said
    assert "“That Council adopt Bylaw No. 3011.”" in said
    assert "why this item: The quoted minutes hold the motion recorded under this item (motion:3802)." in said
    assert "no entry Fix can add: " + unplaced in said


def test_the_read_only_run_says_which_step_failed_and_what_a_changed_page_means(monkeypatch, capsys):
    assert unsaved_run(monkeypatch, snapshot_code=1)[0] == 1
    assert "could not read the page as a check would: Could not load the public page." in capsys.readouterr().out
    code, calls = unsaved_run(monkeypatch, investigate_code=1)
    said = capsys.readouterr().out
    assert code == 1 and len(calls) == 2
    assert "did not finish: Local page inference failed" in said and "add no flag" in said
    assert unsaved_run(monkeypatch, stale=True)[0] == 0
    said = capsys.readouterr().out
    assert "would add no flag while the page differs" in said and "unrated flag(s)" not in said


@pytest.mark.parametrize("wrap", [lambda text: text, lambda text: __import__("json").dumps(text),
                                  lambda text: __import__("json").dumps({"snapshot": text, "flags": []})])
def test_the_read_only_run_can_investigate_a_page_an_earlier_check_kept(monkeypatch, capsys, tmp_path, wrap):
    # As a check stored it (not as Python would write it again): the fingerprint is of this text's page.
    text = '{"page":{"heading":"One","entries":[]},"matter":1}'
    kept = tmp_path / "kept.json"
    kept.write_text(wrap(text))
    code, calls = unsaved_run(monkeypatch, stale=True, argv=["--snapshot", str(kept)])
    assert code == 0
    (first, snap), _ = calls
    assert first[2:] == ["/matters/one", "--snapshot", "-"] and snap["input"] == text.encode()
    assert "the one in the snapshot, which reads differently from the public page now" in capsys.readouterr().out
    kept.write_text('{"flags": []}')
    with pytest.raises(SystemExit, match="page snapshot"):
        unsaved_run(monkeypatch, argv=["--snapshot", str(kept)])


def test_the_read_only_run_is_for_one_topic_and_never_overwrites_a_file(monkeypatch, tmp_path):
    from pipeline.ai import page_check as check
    monkeypatch.setattr(check.subprocess, "run", MagicMock(side_effect=AssertionError("nothing may run")))
    kept = tmp_path / "kept.json"
    kept.write_text("{}")
    for argv in (["/meetings/one"], ["/matters/one", "/matters/two"], ["/matters/one?x=1"], ["/matters/one", "--save"],
                 ["/matters/one", "--output", str(kept)], ["/matters/one", "--origin", "https://openlangford.ca"]):
        with pytest.raises(SystemExit):
            check.main(argv)
    assert kept.read_text() == "{}"
    monkeypatch.setenv("STAFF_GLIMMER_MODEL", check.MODEL)
    with pytest.raises(ValueError, match="Only a topic"):
        read_page("/meetings/one", unsaved=True)


def test_every_check_of_a_topic_queues_one_investigation_of_the_page_it_read(monkeypatch):
    from pipeline.ai import page_check as check
    monkeypatch.delenv("MATTER_INVESTIGATOR_SHADOW", raising=False)
    for path, priority, expected in (("/matters/one", 10, -5), ("/matters/one", 0, -10), ("/meetings/2022-04-19-council", 10, None)):
        cur = MagicMock(rowcount=1)
        db = MagicMock()
        db.cursor.return_value.__enter__.return_value = cur
        cur.fetchone.side_effect = [None, ("77", None), (1,)]
        monkeypatch.setattr(check, "connect", lambda db=db: db)
        data = dict.fromkeys(FIELDS)
        data.update(digest="a" * 64, trace={}, ai_entries=1, ai_flags=[], snapshot="{}")
        read = MagicMock(return_value=data)
        monkeypatch.setattr(check, "read_page", read)
        check.run({"id": 3, "job_type": "check_page", "locked_by": "worker", "attempt_count": 1, "priority": priority,
                   "municipality_id": 1, "args": {"path": path}})
        read.assert_called_once_with(path, capture=expected is not None)
        calls = cur.execute.call_args_list
        saved = next(c for c in calls if c.args[0].startswith("update public.page_reviews"))
        queued = saved.args[1][len(FIELDS)]
        jobs = [c for c in calls if "'investigate_matter'" in c.args[0] and c.args[0].lstrip().startswith("insert")]
        if expected is None:
            assert queued is None and not jobs  # an old report never survives a new check, on any page
            continue
        assert queued.adapted["status"] == "queued" and queued.adapted["job"] == 3 and queued.adapted["digest"] == "a" * 64
        assert len(jobs) == 1 and jobs[0].args[1][1].adapted == {"path": path, "quick_job": 3} and jobs[0].args[1][2] == expected
        assert any("status='cancelled'" in c.args[0] and "investigate_matter" in c.args[0] for c in calls)


def test_local_missing_search_does_not_fall_back_to_remote(monkeypatch):
    from pipeline.ingestion import matter_names
    monkeypatch.setenv("REVIEW_AI_PROVIDER", "openai")
    with pytest.raises(RuntimeError, match="local review model"):
        matter_names.suggest_links(42, local_only=True)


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
