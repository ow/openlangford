import json
from unittest.mock import MagicMock

import pytest
import requests

from pipeline.ingestion import report_summary as writer
from pipeline.ingestion.escribe_attachments import Attachment

ITEM = {"title": "Officer staffing", "item_order": "4.5"}
LINK = {"url": "https://pub-langford.escribemeetings.com/filestream.ashx?DocumentId=123"}
SOURCE = (Attachment("123", "staff.pdf", ITEM["title"], "AgendaItem3", "4.5"), LINK)
QUOTE = "The current plan includes two more officers at $400,585."
REPORT = "Staff Report to Committee of the Whole\n" + QUOTE + "\nThe department requested five instead. " * 10
SUMMARY = "The department requested five more officers instead of the two in the current plan. Staff estimated the cost of two at $400,585."
ANSWER = {"summary": SUMMARY, "evidence": [1]}


def build(monkeypatch, answer=ANSWER):
    session = MagicMock()
    client = session.return_value.__enter__.return_value
    client.post.return_value.json.return_value = {
        "model": writer.MODEL, "done_reason": "stop", "message": {"content": json.dumps(answer)},
    }
    monkeypatch.setattr(requests, "Session", session)
    return client


def test_local_only_and_opt_in(monkeypatch):
    monkeypatch.delenv("REPORT_SUMMARY_MODEL", raising=False)
    assert not writer.enabled()
    monkeypatch.setenv("REPORT_SUMMARY_MODEL", writer.MODEL)
    assert writer.enabled()
    client = build(monkeypatch)
    fields = {"meta": {"key_quotes": []}}
    instance = writer.ReportWriter(None, ".", published=[SOURCE], excerpts={LINK["url"]: REPORT})
    instance.apply(ITEM, None, fields)
    assert fields["plain_english_summary"] == SUMMARY
    assert fields["meta"]["key_quotes"] == []
    assert fields["meta"]["report_summary"]["model"] == writer.MODEL
    assert client.post.call_args.args == ("http://127.0.0.1:11434/api/chat",)
    assert client.trust_env is False
    assert client.post.call_args.kwargs["allow_redirects"] is False
    again = {"meta": {}}
    instance.apply(ITEM, fields, again)
    assert again["plain_english_summary"] == SUMMARY
    client.post.assert_called_once()


@pytest.mark.parametrize("change", [
    {"summary": SUMMARY.replace("$400,585", "$400,586")},
    {"summary": SUMMARY.replace("requested", "approved")},
    {"evidence": ["The report never said this."]},
    {"evidence": [99]}, {"evidence": []}, {"summary": None}, {"summary": "Report received."},
])
def test_fail_closed(change):
    assert writer.validate({**ANSWER, **change}, REPORT) is None


def test_never_guess_or_overwrite_manual(monkeypatch):
    client = build(monkeypatch)
    instance = writer.ReportWriter(None, ".", published=[SOURCE], excerpts={LINK["url"]: REPORT})
    fields = {"meta": {}, "plain_english_summary": "Original."}
    instance.apply(ITEM, {"meta": {"manual": {"summary": {}}}}, fields)
    instance.apply({**ITEM, "item_order": "4.6"}, None, fields)
    instance.apply({**ITEM, "title": "New fire station"}, None, fields)
    instance.published = [SOURCE, SOURCE]
    instance.apply(ITEM, None, fields)
    instance.excerpts.clear()
    instance.apply(ITEM, None, fields)
    client.post.assert_not_called()
    assert fields == {"meta": {}, "plain_english_summary": "Original."}


def test_local_outage_does_not_stop_ingest_or_retry_per_item(monkeypatch):
    client = build(monkeypatch)
    client.post.side_effect = requests.Timeout()
    instance = writer.ReportWriter(None, ".", published=[SOURCE], excerpts={LINK["url"]: REPORT})
    fields = {"meta": {}, "plain_english_summary": "Original."}
    for _ in range(2):
        instance.apply(ITEM, None, fields)
    client.post.assert_called_once()
    assert fields["plain_english_summary"] == "Original."


def test_number_in_an_uncited_passage_does_not_count():
    text = REPORT + " x" * 300 + " Cost might be $500,000."
    assert writer.validate({**ANSWER, "summary": SUMMARY.replace("$400,585", "$500,000")}, text) is None


def test_archive_uses_one_linked_report_and_never_crosses_titles(monkeypatch):
    client = build(monkeypatch)
    db = MagicMock()
    docs, sections = MagicMock(), MagicMock()
    db.table.side_effect = {"extracted_documents": docs, "document_sections": sections}.__getitem__
    selected = docs.select.return_value.eq.return_value.eq.return_value.limit.return_value.execute.return_value
    selected.data = [{"id": 123}]
    query = sections.select.return_value.eq.return_value.eq.return_value
    query.order.return_value.order.return_value.limit.return_value.execute.return_value.data = [{"section_text": REPORT}]
    instance = writer.ReportWriter(db, ".", published=[])
    fields = {"meta": {}}
    instance.apply(ITEM, {"id": 81, "title": "Facility expansion"}, fields)
    db.table.assert_not_called()
    instance.apply(ITEM, {**ITEM, "id": 81}, fields)
    assert fields["plain_english_summary"] == SUMMARY
    sections.select.return_value.eq.assert_called_with("agenda_item_id", 81)
    sections.select.return_value.eq.return_value.eq.assert_called_with("extracted_document_id", 123)
    selected.data.append({"id": 124})
    instance.apply(ITEM, {**ITEM, "id": 81}, fields)
    client.post.assert_called_once()


def test_equivalent_cost_and_ratio_formatting_is_not_a_new_number():
    report = "The plan cost $6,415.00 at a ratio of 1:750."
    summary = "The plan cost $6,415 to maintain staffing at a ratio of one officer per 750 residents, according to the report."
    assert writer.validate({"summary": summary, "evidence": [1]}, report) == summary
    assert writer.validate({"summary": summary.replace("750", "751"), "evidence": [1]}, report) is None
    assert writer.validate({"summary": summary.replace("$6,415", "$6,415.50"), "evidence": [1]}, report) is None


def test_prose_quantities_preserve_percentages_and_time_of_day():
    assert writer._numbers("ten percent; 10 a.m.; $1,001,462.00") == writer._numbers("10%; 10:00am; $1001462")
    assert writer._numbers("2:00pm") != writer._numbers("2 a.m.")
    assert writer._numbers("six percent") != writer._numbers("6")


def test_money_scale_is_significant():
    assert writer._numbers("$5.88 million") == writer._numbers("$5,880,000")
    assert writer._numbers("$82.4M") == writer._numbers("$82,400,000")
    assert writer._numbers("$82.4 million") != writer._numbers("$82.4")


def test_rewrite_once_without_weakening_the_checks(monkeypatch):
    client = build(monkeypatch)
    response = client.post.return_value
    ok = response.json.return_value
    bad = {**ok, "message": {"content": json.dumps({**ANSWER, "summary": "You can decide. " + SUMMARY})}}
    response.json.side_effect = [bad, ok]
    assert writer.draft(ITEM["title"], REPORT) == SUMMARY
    assert client.post.call_count == 2
    response.json.side_effect = [bad, bad]
    assert writer.draft(ITEM["title"], REPORT) is None
    assert client.post.call_count == 4


def test_respects_abstention(monkeypatch):
    client = build(monkeypatch, {"summary": "", "evidence": []})
    assert writer.draft(ITEM["title"], REPORT) is None
    client.post.assert_called_once()


def test_more_than_eight_valid_passages_are_allowed():
    report = REPORT + " supporting material" * 360
    assert writer.validate({**ANSWER, "evidence": list(range(1, 11))}, report) == SUMMARY


def test_glimmer_only_and_no_implicit_remote(monkeypatch):
    for name in ["mistral-5-nano:latest", "muse-glimmer-1.5:cloud", ""]:
        monkeypatch.setenv("REPORT_SUMMARY_MODEL", name)
        assert not writer.enabled()
    monkeypatch.setenv("REPORT_SUMMARY_MODEL", "muse-glimmer-1.5:latest")
    assert writer.enabled()
    client = build(monkeypatch)
    assert writer.draft("Officer staffing", REPORT) == SUMMARY
    assert client.post.call_args.kwargs["json"]["model"] == "muse-glimmer-1.5:latest"


def test_a_previous_bylaw_is_background_not_this_meetings_decision():
    report = "Council acted to adopt the interim tree bylaw (Bylaw No. 2115) on December 21, 2022."
    text = "Staff proposed consulting residents on a longer term tree protection plan to replace the temporary rules adopted in December 2022."
    reply = {"summary": text, "evidence": [1]}
    assert writer.validate(reply, report, meeting_date="2023-01-16") == text
    assert writer.validate(reply, report, meeting_date="2022-12-19") is None
    assert writer.validate(reply, report.replace("adopt", "discuss"), meeting_date="2023-01-16") is None
    assert writer.validate({**reply, "summary": text + " Council adopted the plan."}, report,
                           meeting_date="2023-01-16") is None


def test_prefer_complete_sentences_when_chunking_comparisons():
    lead = "A" * 455 + "."
    comparison = "The estimate " + "includes these costs " * 12 + "of $500,000."
    assert writer.passages(lead + " " + comparison) == {1: lead, 2: comparison}
