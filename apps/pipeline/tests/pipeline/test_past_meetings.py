from dataclasses import replace
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock

from pipeline.past_meetings import JOB_TYPE, enqueue_recent, job_pending, minutes_only, needs_intake, verified_minutes
from pipeline.scrapers.base import ScrapedMeeting


TODAY = date(2026, 12, 9)
DAY = date(2026, 12, 1)
SOURCE_ID = "358d6561-962f-4638-8bd8-2ad3871894bc"
BASE = "https://pub-langford.escribemeetings.com"
URL = f"{BASE}/Meeting.aspx?Id={SOURCE_ID}&Agenda=PostMinutes"
MEETING = ScrapedMeeting(
    source_id=SOURCE_ID, date=DAY, title="Special Council", meeting_type="Special Council",
    organization_name="Langford",
    meta={"escribe_meeting": {"Id": SOURCE_ID, "MeetingType": "Special Council Meeting",
                              "MeetingLinks": [{"Type": "PostMinutes", "Format": "HTML", "Url": URL}]}},
)
HTML = """<section class="Agenda"><header class="AgendaHeader">
<h1 id="AgendaHeaderTitle" class="AgendaHeaderTitle">Special Council Minutes</h1>
<div class="AgendaHeaderDetails">Tuesday, December 1, 2026 at 5:30 p.m.</div>
</header><div class="AgendaItemContainer" id="AgendaItem1">
Council moved to adopt the revised document and instructed staff to report back at the following meeting.
</div></section>"""


def test_date_window_and_processed_rows():
    assert needs_intake(MEETING, {"status": "Planned"}, TODAY)
    assert needs_intake(MEETING, {"status": "Planned", "has_minutes": True}, TODAY)
    assert needs_intake(MEETING, {"status": "Occurred", "has_minutes": False}, TODAY)
    assert not needs_intake(MEETING, {"status": "Completed", "has_minutes": True}, TODAY)
    assert not needs_intake(MEETING, {"status": "Cancelled"}, TODAY)
    assert not needs_intake(replace(MEETING, date=TODAY), {}, TODAY)
    assert not needs_intake(replace(MEETING, date=TODAY - timedelta(days=15)), {}, TODAY)


def test_only_exact_official_minutes(tmp_path):
    scraper = SimpleNamespace(base_url=BASE)
    probe = minutes_only(MEETING, scraper)
    path = tmp_path / "Minutes" / "Minutes.html"
    path.parent.mkdir()
    sidecar = path.with_suffix(".html.url")
    sidecar.write_text(URL)
    path.write_text("<html>Access denied: verify that you're human</html>")
    assert not verified_minutes([path], probe, scraper)
    path.write_text(HTML.replace("December 1,", "December 8,"))
    assert not verified_minutes([path], probe, scraper)
    path.write_text(HTML)
    assert verified_minutes([path], probe, scraper)
    sidecar.write_text(URL.replace(SOURCE_ID, "different-meeting"))
    assert not verified_minutes([path], probe, scraper)


def test_retry_waits_and_caps():
    now = datetime(2026, 12, 9, 12, tzinfo=timezone.utc)
    failure = {"job_type": JOB_TYPE, "status": "failed", "finished_at": now.isoformat()}
    assert job_pending([failure], now)
    assert not job_pending([failure], now + timedelta(hours=6))
    assert job_pending([failure] * 3, now + timedelta(days=1))
    assert job_pending([{"job_type": "ingest_meeting", "status": "running"}], now)
    assert job_pending([{"job_type": JOB_TYPE, "status": "succeeded"}], now)


def test_unavailable_minutes_wait_for_real_post_then_enqueue_once():
    archiver = MagicMock()
    archiver.municipality.id = 1
    archiver.scraper.base_url = BASE
    jobs, recorded = [], []
    data = {"source_meetings": [{"id": 2442, "ingested_meeting_id": 992, "status": "scheduled"}],
            "meetings": [{"id": 992, "status": "Planned", "has_minutes": False, "meeting_date": DAY.isoformat(),
                          "type": MEETING.meeting_type}], "pipeline_jobs": jobs}

    class Query:
        def __init__(self, table):
            self.name = table

        def __getattr__(self, _):
            return lambda *args, **kwargs: self

        def insert(self, row):
            assert self.name == "pipeline_jobs"
            recorded.append(row)
            jobs.append({**row, "status": "queued"})
            return self

        def execute(self):
            return SimpleNamespace(data=data[self.name])

    db = SimpleNamespace(table=Query)
    archiver.scraper.download_documents.return_value = []
    assert enqueue_recent(db, archiver, [MEETING], TODAY) == 0
    assert not jobs
    archiver._record_source_meetings.assert_not_called()

    def download(meeting, folder):
        path = Path(folder) / "Minutes" / "Minutes.html"
        path.parent.mkdir()
        path.write_text(HTML)
        path.with_suffix(".html.url").write_text(URL)
        return [path]

    archiver.scraper.download_documents.side_effect = download
    assert enqueue_recent(db, archiver, [MEETING], TODAY) == 1
    archiver._record_source_meetings.assert_called_once_with([MEETING])
    assert recorded[0]["args"] == {"source_meeting_id": 2442}
    assert enqueue_recent(db, archiver, [MEETING], TODAY) == 0
    assert len(recorded) == 1
    assert archiver.scraper.download_documents.call_count == 2

    data["source_meetings"].append({"id": 2443, "ingested_meeting_id": 992})
    jobs.clear()
    assert enqueue_recent(db, archiver, [MEETING], TODAY) == 0
    assert archiver.scraper.download_documents.call_count == 2
