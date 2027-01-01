from datetime import date
from hashlib import sha256
import json

from pipeline.ingestion.late_attendance import (
    embedded_roster, html_roster, official_html_url, official_minutes_section, verified, write_missing,
)
from pipeline.ingestion.roster_attendance import attendance_from_text


BASE = "https://pub-langford.escribemeetings.com"
MID = "b3e00e65-8200-4120-b0bd-ebbdbe192c08"
DAY = date(2026, 11, 24)
PEOPLE = [{"person_id": 50, "name": "Brandy Gordon"},
          {"person_id": 143, "name": "Stew Young"},
          {"person_id": 60, "name": "Wendy Hobbs"}]
HTML = b"""
<section class="Agenda"><header class="AgendaHeader"><h1 class="AgendaHeaderTitle">Council Minutes</h1>
<div class="AgendaHeaderDetails">Tuesday, November 24, 2026 at 5:30 p.m.</div>
<div class="AgendaHeaderAttendanceTable">
  <div><div class="Label">PRESENT:</div><div class="Value"><ul>
  <li>Mayor S. Young</li><li>Councillor B. Gordon - Arrived at 5:35 pm</li>
  </ul></div></div>
  <div><div class="Label">ATTENDING:</div><div class="Value"><ul>
  <li>Councillor W. Hobbs</li></ul></div></div>
</div></header>
<div class="AgendaItemContainer">Council considered the application and carried the motion. Contact clerk@example.com.</div>
</section><aside>Do not import me.</aside>
"""


def test_uses_only_original_minutes_url_for_same_meeting():
    path = f"/Meeting.aspx?Id={MID}&Agenda=PostMinutes&lang=English"
    def url(link):
        return official_html_url(BASE, {"Id": MID, "MeetingLinks": [{"Type": "PostMinutes", "Format": "HTML", "Url": link}]})
    assert url(path) == BASE + path
    assert url(path.replace(MID, "wrong")) is None
    assert url(path.replace("PostMinutes", "Agenda")) is None
    assert url("https://example.test" + path) is None


def test_official_minutes_roster_is_date_bound_and_not_a_ballot():
    text = html_roster(HTML, DAY)
    assert html_roster(HTML, date(2026, 11, 17)) is None
    assert html_roster(HTML.replace(b"Council Minutes", b"Council Agenda"), DAY) is None
    result = attendance_from_text(PEOPLE, 408, str(DAY), text, BASE + "/minutes", sha256(HTML).hexdigest(),
                                  method="original_minutes_attendance")
    assert [r["person_id"] for r in result["records"]] == [50, 143]
    assert result["unresolved"][0]["person_id"] == 60
    proof = json.loads(result["records"][0]["notes"])
    assert proof["state"] == "present"
    assert "Arrived at 5:35 pm" in proof["source_quote"]
    assert verified(result["records"][0], 408, str(DAY))
    assert not verified(result["records"][0], 989, str(DAY))


def test_native_packet_page_cannot_be_attached_to_a_same_day_different_kind():
    packet = {"page_count": 57, "full_text": """
Other document
Page 27 of 57
1
Special Council Minutes
November 17, 2026, 5:30 p.m.
Council Chambers
PRESENT:
Mayor S. Young
Councillor B. Gordon - Arrived at 5:35 pm
ATTENDING:
Staff
Page 28 of 57
Another document
"""}
    ref = {"page_start": 28, "title": "Special Council Minutes"}
    day = date(2026, 11, 17)
    text = embedded_roster(packet, ref, {"title": "Special Council", "type": "Special Council"}, day)
    assert text and "Arrived at 5:35 pm" in text
    assert embedded_roster(packet, ref, {"title": "Regular Council", "type": "Regular Council"}, day) is None
    assert embedded_roster(packet, ref, {"title": "Special Council", "type": "Special Council"}, DAY) is None
    assert embedded_roster({**packet, "full_text": packet["full_text"] + "\nPage 28 of 57"},
                           ref, {"title": "Special Council", "type": "Special Council"}, day) is None


def test_reconcile_preserves_notes_and_uses_no_overwrite_for_insert():
    operations = []
    class Query:
        def __getattr__(self, method):
            def call(*args, **kwargs):
                operations.append((method, args, kwargs))
                return self
            return call
    q = Query()
    records = [{"person_id": p, "notes": "new evidence", "attendance_mode": "Unknown"} for p in [1, 2, 3]]
    write_missing(q, 408, records, {1: {"notes": "manual"}, 2: {"notes": None}})
    assert not any(method == "eq" and args == ("person_id", 1) for method, args, _ in operations)
    assert ("eq", ("person_id", 2), {}) in operations and ("is_", ("notes", "null"), {}) in operations
    inserts = [op for op in operations if op[0] == "upsert"]
    assert inserts == [("upsert", ([{"meeting_id": 408, **records[2]}],),
                        {"on_conflict": "meeting_id,person_id", "ignore_duplicates": True})]


def test_watcher_saves_late_html_and_embedded_roster_only_once():
    from types import SimpleNamespace
    from pipeline.ingestion.late_attendance import reconcile_recent

    meeting17 = {"id": 990, "meeting_date": "2026-11-17", "title": "Special Council",
                 "type": "Special Council", "status": "Planned", "has_minutes": True, "calendar": {"source_id": "older"}}
    meeting24 = {"id": 408, "meeting_date": str(DAY), "title": "Regular Council",
                 "type": "Regular Council", "status": "Occurred", "has_minutes": False, "calendar": {"source_id": MID}}
    roster = {"person_id": 143, "start_date": "2026-11-02", "end_date": None, "people": {"name": "Stew Young"}}
    packet = {"id": 2642, "meeting_id": 408, "source_url": BASE + "/FileStream.ashx?DocumentId=19546",
              "file_hash": "a" * 64, "page_count": 57}
    full_text = "Page 27 of 57\n1\nSpecial Council Minutes\nNovember 17, 2026\nPRESENT:\nMayor S. Young\nATTENDING:\nStaff\nPage 28 of 57"
    rows = []
    wrote = []
    minutes = []
    class Db:
        def table(self, name):
            class Query:
                fields = None
                def __getattr__(self, method):
                    return lambda *args, **kwargs: self
                def select(self, fields):
                    self.fields = fields
                    return self
                def upsert(self, payload, **kwargs):
                    assert kwargs["ignore_duplicates"]
                    if name == "documents":
                        assert not minutes
                        minutes.append(payload)
                    else:
                        assert name == "attendance"
                        wrote.extend(payload)
                        rows.extend(payload)
                    return self
                def update(self, payload):
                    assert name == "meetings"
                    assert payload == {"has_minutes": True, "minutes_url": minutes[0]["source_url"]}
                    meeting24.update(payload)
                    return self
                def execute(self):
                    data = {
                        "organizations": [{"id": 1}], "meetings": [meeting17, meeting24],
                        "memberships": [roster], "attendance": rows,
                        "documents": {"full_text": full_text} if self.fields == "full_text"
                            else minutes if self.fields == "id,file_path"
                            else [{"meeting_id": 990}, *minutes] if self.fields == "meeting_id"
                            else [packet.copy()],
                        "extracted_documents": [{"document_id": 2642, "title": "Special Council Minutes", "page_start": 28}],
                    }[name]
                    return SimpleNamespace(data=data)
            return Query()

    class Scraper:
        base_url = BASE
        def __init__(self):
            self.calls = []
            def get(url, **kwargs):
                assert MID in url
                return SimpleNamespace(content=HTML, status_code=200, raise_for_status=lambda: None)
            self.session = SimpleNamespace(get=get)
        def _fetch_meetings_for_type(self, kind, max_pages):
            self.calls.append(kind)
            assert max_pages == 1
            return [{"Id": MID, "MeetingLinks": [
                {"Type": "PostMinutes", "Format": "HTML", "Url": f"/Meeting.aspx?Id={MID}&Agenda=PostMinutes"},
            ]}] if kind == "Council Meeting" else []
        def _parse_meeting_date(self, entry):
            return DAY

    source = Scraper()
    reconcile_recent(Db(), source, 1, date(2026, 12, 1))
    assert {(a["meeting_id"], json.loads(a["notes"])["source_page"]) for a in wrote} == {(408, 1), (990, 28)}
    assert len(minutes) == 1
    doc = minutes[0]
    assert doc["meeting_id"] == 408 and doc["file_path"] == "Minutes/Minutes.html"
    assert doc["file_hash"] == sha256(HTML).hexdigest() and doc["page_count"] is None
    assert "Council considered the application" in doc["full_text"]
    assert "clerk@example.com" not in doc["full_text"]
    assert "Do not import me" not in doc["full_text"]
    call_count = len(source.calls)
    reconcile_recent(Db(), source, 1, date(2026, 12, 1))
    assert len(wrote) == 2 and len(source.calls) == call_count

    # A complete attendance roster must not prevent an independent document repair.
    minutes.clear()
    assert meeting24["has_minutes"] is True  # A presence flag alone is not a document.
    reconcile_recent(Db(), source, 1, date(2026, 12, 1))
    assert len(minutes) == 1 and len(wrote) == 2


def test_minutes_body_rejects_a_challenge_wrong_date_or_empty_shell():
    assert official_minutes_section(b"<title>Verifying your browser</title>", DAY) is None
    assert official_minutes_section(HTML, date(2026, 11, 17)) is None
    assert official_minutes_section(HTML.replace(b"AgendaItemContainer", b"unrelated"), DAY) is None
    assert official_minutes_section(HTML, DAY) is not None


def test_separate_minutes_pdf_on_revised_later_agenda(monkeypatch):
    """Dec 1: no PostMinutes, no embedded packet. Dec 8's consent item links a separate file."""
    from types import SimpleNamespace
    from unittest.mock import MagicMock
    from pipeline.ingestion import late_attendance as late
    from pipeline.ingestion import escribe_attachments

    target = dict(id=992, meeting_date="2026-12-01", type="Special Council", title="Special Council",
                  status="Planned", has_minutes=False, calendar={"source_id": "earlier"})
    later = dict(target, id=991, meeting_date="2026-12-08", type="Regular Council",
                 title="Regular Council", calendar={"source_id": MID}, has_minutes=True)
    url = BASE + f"/Meeting.aspx?Id={MID}&Agenda=Agenda&lang=English"
    source = SimpleNamespace(base_url=BASE, session=MagicMock(), _fetch_meetings_for_type=lambda *a, **k: [])
    html = b"""<section class="Agenda"><header class="AgendaHeader">
        <h1 class="AgendaHeaderTitle">Council Agenda</h1>
        <div class="AgendaHeaderDetails">December 8, 2026</div></header>
        <div class="AgendaItem AgendaItem8"><div class="AgendaItemTitle">CONSENT AGENDA</div>
        <a href="filestream.ashx?DocumentId=19646">20261124 - Council Minutes.pdf</a>
        <a href="filestream.ashx?DocumentId=19647">20261201 - SP Council Minutes.pdf</a></div></section>"""
    source.session.get.return_value.content = html
    source.session.get.return_value.status_code = 200
    fetcher = MagicMock()
    factory = MagicMock()
    factory.return_value.__enter__.return_value = fetcher
    monkeypatch.setattr(escribe_attachments, "AttachmentFetcher", factory)
    data = b"%PDF-test"
    fetcher.fetch_pdf.return_value = data
    native = "Special Council Minutes\nDecember 1, 2026, 5:30 p.m.\nPRESENT: Mayor S. Young\nREGRETS: Councillor W. Hobbs\nATTENDING: Staff"
    monkeypatch.setattr(late, "first_page_text", lambda path: native)
    db = MagicMock()
    rows = []
    def table(name):
        q = MagicMock()
        for attr in ("select", "eq", "gte", "lt", "order", "limit", "in_"):
            getattr(q, attr).return_value = q
        def execute():
            return SimpleNamespace(data={
                "organizations": [{"id": 1}], "meetings": [later, target],
                "memberships": [dict(person_id=p["person_id"], people=p, start_date=None, end_date=None)
                                for p in PEOPLE[1:]],
                "attendance": rows, "extracted_documents": [],
                "documents": [{"meeting_id": 991}] if q.select.call_args.args[0] == "meeting_id" else
                             [dict(id=2646, meeting_id=991, source_url=url)],
            }[name])
        q.execute.side_effect = execute
        q.upsert.side_effect = lambda payload, **kwargs: rows.extend(payload) or MagicMock()
        return q
    db.table.side_effect = table
    def run():
        late.reconcile_recent(db, source, 1, date(2027, 1, 1))
    run()
    assert len(rows) == 2
    assert all(r["meeting_id"] == 992 and verified(r, 992, "2026-12-01") for r in rows)
    notes = [json.loads(r["notes"]) for r in rows]
    assert {n["person_id"]: n["state"] for n in notes} == {143: "present", 60: "absent"}
    assert all(n["source_sha256"] == sha256(data).hexdigest() and n["source_page"] == 1
               and n["source_url"] == BASE + "/filestream.ashx?DocumentId=19647" for n in notes)
    run()
    assert len(rows) == 2
    fetcher.fetch_pdf.assert_called_once_with("19647")
    rows.clear()
    for wrong in (native.replace("December 1,", "December 2,"), native.replace("Special", "Regular"),
                  native.replace("Minutes", "Agenda")):
        monkeypatch.setattr(late, "first_page_text", lambda path: wrong)
        run()
        assert not rows
    monkeypatch.setattr(late, "first_page_text", lambda path: native)
    fetcher.fetch_pdf.return_value = b"<html>Verifying your browser</html>"
    run()
    assert not rows
    fetcher.reset_mock()
    fetcher.fetch_pdf.return_value = data
    for wrong in (html.replace(b"December 8,", b"December 9,"), html.replace(b"20261201", b"20261202"),
                  html.replace(b"</div></section>", b'<a href="filestream.ashx?DocumentId=99">20261201 - SP Council Minutes.pdf</a></div></section>')):
        source.session.get.return_value.content = wrong
        run()
        assert not rows
    source.session.get.return_value.content = html
    later["calendar"]["source_id"] = "other"
    run()
    assert not rows
    fetcher.fetch_pdf.assert_not_called()
