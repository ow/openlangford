"""Regression tests for the recording-only leg of the recurring meeting sweep."""
from datetime import date, timedelta
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

from pipeline import past_video
from pipeline.scrapers.base import ScrapedMeeting
from .test_upcoming_agendas import DB, Query

TODAY = date(2026, 12, 9)
HELD = TODAY - timedelta(days=1)
SOURCE = "a9d4b010-6031-4b91-b569-4ff05e542571"
PLAYER = f"{past_video._PLAYER}?Id={SOURCE}"
FILE = "lite_encoder_CM_2026-12-08-05-31.mp4"
MEDIA = f"https://video.isilive.ca/langford/{FILE}"
HTML = f'<div id="isi_player" data-client_id="langford" data-file_name="{FILE}"></div>'.encode()


class UpdateQuery(Query):
    def neq(self, col, val):
        return self._add(lambda row: row.get(col) is not None and row.get(col) != val)

    def update(self, record):
        self.record = record
        return self

    def execute(self):
        if not hasattr(self, "record"):
            return super().execute()
        rows = [row for row in self.db[self.name] if all(test(row) for test in self.tests)]
        for row in rows:
            row.update(self.record)
        return SimpleNamespace(data=rows)


class UpdateDB(DB):
    def table(self, name):
        return UpdateQuery(self.tables, name)


def response(status, body, **headers):
    result = MagicMock(status_code=status, headers=headers)
    result.__enter__.return_value = result
    result.iter_content.return_value = [body]
    return result


def media_response(body=b"\x00\x00\x00\x1cftyp" + b"\0" * 24):
    return response(206, body, **{"Content-Type": "video/mp4", "Content-Range": "bytes 0-31/90000"})


@pytest.fixture
def data():
    meeting = ScrapedMeeting(HELD, "Council Meeting", "Regular Council", source_id=SOURCE)
    db = UpdateDB(
        source_meetings=[dict(source_id=SOURCE, ingested_meeting_id=408, municipality_id=1, source_type="escribe")],
        meetings=[dict(id=408, municipality_id=1, type="Regular Council", meeting_date=HELD.isoformat(),
                       status="Planned", video_url=None, has_minutes=False)],
    )
    archiver = SimpleNamespace(
        municipality=SimpleNamespace(slug="langford", id=1),
        scraper=SimpleNamespace(base_url=past_video._CITY, session=MagicMock()),
    )
    archiver.scraper.session.get.side_effect = [response(200, HTML), media_response()]
    return db, archiver, meeting


def test_attach_existing_without_minutes_once(data):
    db, archiver, meeting = data
    assert past_video.attach_recent(db, archiver, [meeting], TODAY) == [408]
    assert db.tables["meetings"][0]["video_url"] == PLAYER
    assert db.tables["meetings"][0]["has_minutes"] is False
    assert db.tables["meetings"][0]["status"] == "Planned"
    assert past_video.attach_recent(db, archiver, [meeting], TODAY) == []
    calls = archiver.scraper.session.get.call_args_list
    assert [c.args[0] for c in calls] == [PLAYER, MEDIA]
    assert all(not c.kwargs["allow_redirects"] and c.kwargs["verify"] for c in calls)
    assert calls[1].kwargs["headers"] == {"Range": "bytes=0-31"}


@pytest.mark.parametrize(("status", "html"), [
    (200, b'<div id="isi_player"></div>'),
    (200, HTML.replace(b"langford", b"another-city")),
    (200, HTML.replace(FILE.encode(), b"../../other/recording.mp4")),
    (200, HTML.replace(FILE.encode(), b"https://other.example/recording.mp4")),
    (302, HTML),
])
def test_ignore_blank_wrong_tenant_unsafe_filename_or_redirect(data, status, html):
    db, archiver, meeting = data
    archiver.scraper.session.get.side_effect = [response(status, html)]
    assert past_video.attach_recent(db, archiver, [meeting], TODAY) == []
    assert db.tables["meetings"][0]["video_url"] is None


def test_parked_media_with_mp4_content_type_is_not_video(data):
    db, archiver, meeting = data
    archiver.scraper.session.get.side_effect = [response(200, HTML), media_response(b"<html>not uploaded yet</html>   ")]
    assert past_video.attach_recent(db, archiver, [meeting], TODAY) == []


@pytest.mark.parametrize(("field", "value"), [
    ("municipality_id", 2), ("meeting_date", TODAY.isoformat()), ("type", "Committee"),
    ("status", "Cancelled"), ("video_url", "https://existing.example/recording"),
])
def test_does_not_probe_or_write_to_wrong_or_already_covered_row(data, field, value):
    db, archiver, meeting = data
    db.tables["meetings"][0][field] = value
    assert past_video.attach_recent(db, archiver, [meeting], TODAY) == []
    archiver.scraper.session.get.assert_not_called()
    assert db.tables["meetings"][0][field] == value


@pytest.mark.parametrize("change", ["today", "stale", "bad-guid", "no-link", "ambiguous", "wrong-host", "wrong-city"])
def test_ignores_out_of_scope_or_unverified_candidates(data, change):
    db, archiver, meeting = data
    if change == "today":
        meeting.date = TODAY
    elif change == "stale":
        meeting.date = TODAY - timedelta(days=15)
    elif change == "bad-guid":
        meeting.source_id = "//evil.example"
    elif change == "no-link":
        db.tables["source_meetings"].clear()
    elif change == "ambiguous":
        db.tables["source_meetings"].append({**db.tables["source_meetings"][0], "source_id": "another-guid"})
    elif change == "wrong-host":
        archiver.scraper.base_url += ".evil.example"
    elif change == "wrong-city":
        archiver.municipality.slug = "elsewhere"
    assert past_video.attach_recent(db, archiver, [meeting], TODAY) == []
    archiver.scraper.session.get.assert_not_called()


def test_concurrent_publication_does_not_overwrite_existing_url(data):
    db, archiver, meeting = data

    def racing_get(url, **_):
        if url == PLAYER:
            return response(200, HTML)
        db.tables["meetings"][0]["video_url"] = "https://existing.example/new-recording"
        return media_response()

    archiver.scraper.session.get.side_effect = racing_get
    assert past_video.attach_recent(db, archiver, [meeting], TODAY) == []
    assert db.tables["meetings"][0]["video_url"] == "https://existing.example/new-recording"
