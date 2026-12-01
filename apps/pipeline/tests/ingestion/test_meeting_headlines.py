from pipeline.ingestion import meeting_headlines as mh
from pipeline.ingestion.meeting_headlines import HEADLINES_VERSION, PointHeadlines, generate, meeting_points, needs_headlines

HELD = {"status": "Occurred", "summary": "- Record-style note.", "meta": {"highlights": {"bullets": [
    "Approved applying for $77,230 for emergency equipment.", " Asked staff to review election procedures. ",
]}}}
PLANNED = {"status": "Planned", "has_agenda": True,
           "summary": "- A draft bylaw would change when Council meets.\n- Staff propose seeking $77,230."}


def test_points_come_from_highlights_or_a_planned_agenda_summary():
    assert meeting_points(HELD) == ["Approved applying for $77,230 for emergency equipment.", "Asked staff to review election procedures."]
    assert meeting_points(PLANNED) == ["A draft bylaw would change when Council meets.", "Staff propose seeking $77,230."]
    # A held meeting without highlights, a planned one without an agenda, and prose summaries have no points.
    assert meeting_points({"status": "Occurred", "summary": "- Record-style note."}) == []
    assert meeting_points({**PLANNED, "has_agenda": False}) == []
    assert meeting_points({**PLANNED, "summary": "One paragraph."}) == []


def test_headlines_are_stale_until_they_match_the_points_and_version():
    assert needs_headlines(PLANNED)
    points = [{"text": t, "headline": "x"} for t in meeting_points(PLANNED)]
    current = {**PLANNED, "meta": {"headlines": {"version": HEADLINES_VERSION, "points": points}}}
    assert not needs_headlines(current)
    assert needs_headlines({**PLANNED, "meta": {"headlines": {"version": "0", "points": points}}})
    assert needs_headlines({**current, "summary": "- A rewritten point.\n- Staff propose seeking $77,230."})
    assert not needs_headlines({"status": "Cancelled", "summary": ""})


def test_generate_keys_cleaned_headlines_by_point_text(monkeypatch):
    seen = {}

    def fake_json(prompt, **kwargs):
        seen["prompt"] = prompt
        return PointHeadlines.model_validate({"points": [
            {"index": 0, "headline": ' "Meeting times could change." '},
            {"index": 1, "headline": "  "},
            {"index": 7, "headline": "Not a point"},
        ]})

    monkeypatch.setattr(mh.ai, "json", fake_json)
    assert generate(PLANNED) == {"version": HEADLINES_VERSION, "points": [
        {"text": "A draft bylaw would change when Council meets.", "headline": "Meeting times could change"},
    ]}
    assert '"planned": true' in seen["prompt"]
    assert "meeting_notes" not in seen["prompt"]
    generate(HELD)
    assert '"meeting_notes": "- Record-style note."' in seen["prompt"]
    assert generate({"status": "Cancelled"}) is None
