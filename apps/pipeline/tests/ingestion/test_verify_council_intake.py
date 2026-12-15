import json

import pytest

from pipeline.ingestion.verify_council_intake import completion_problems

MEETING = 991
DATE = "2026-12-08"


def entry(person, state):
    return {"person_id": person, "meeting_id": MEETING, "notes": json.dumps({
        "person_id": person, "meeting_id": MEETING, "local_date": DATE, "state": state,
        "schema": "council-attendance/v1", "method": "original_minutes_attendance",
        "source_url": "https://langford.ca/example.pdf", "source_quote": "Named on page one.",
        "source_page": 1, "source_sha256": "a" * 64,
    })}


@pytest.fixture
def source():
    return {"records": [entry(1, "present"), entry(2, "absent")], "unresolved": []}


def test_motion_only_import_is_not_complete(source):
    issues = completion_problems(MEETING, DATE, source, [], [{}] * 18, [{}] * 8, 18, 8)
    assert issues == ["Missing verified attendance for person 1.", "Missing verified attendance for person 2."]


def test_complete_readback_accepts_roster_and_counts(source):
    assert completion_problems(MEETING, DATE, source, source["records"], [{}] * 18, [{}] * 8, 18, 8) == []


def test_conflicts_and_inferred_ballots_count_fail(source):
    saved = [entry(1, "absent"), entry(2, "absent")]
    issues = completion_problems(MEETING, DATE, source, saved, [{}], [{}] * 9, 18, 8)
    assert "Attendance conflicts with the source for person 1; review rather than overwrite." in issues
    assert "Motion rows: expected 18, found 1." in issues
    assert "Named vote rows: expected 8, found 9." in issues


def test_unreadable_or_unresolved_roster_never_passes():
    source = {"records": [], "unresolved": [{"person_id": 1, "name": "Unresolved member", "reason": "no named roster"}]}
    issues = completion_problems(MEETING, DATE, source, [], [], [], 0, 0)
    assert issues == ["Roster unresolved: Unresolved member (no named roster)",
                      "No verified roster entries were established from the supplied minutes."]
