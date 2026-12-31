"""Local generation must not cross the paid-provider boundary in either direction."""
import os
from unittest.mock import MagicMock

import pytest
from pydantic import BaseModel

from pipeline import ai
from pipeline.ai.providers.glimmer import GlimmerProvider, MODEL
from pipeline.ai.providers.openai import OpenAIProvider
from pipeline.ai import staff_worker


class Draft(BaseModel):
    summary: str


@pytest.fixture
def local(monkeypatch):
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.setenv("WRITING_AI_PROVIDER", "ollama")
    monkeypatch.setenv("WRITING_AI_MODEL", MODEL)
    monkeypatch.setenv("REVIEW_AI_PROVIDER", "openai")
    session = MagicMock()
    monkeypatch.setattr("requests.Session", lambda: session)
    http = session.__enter__.return_value
    http.post.return_value.status_code = 200
    http.post.return_value.json.return_value = {
        "model": MODEL, "done": True, "done_reason": "stop",
        "message": {"content": '{"summary":"approved"}'}, "prompt_eval_count": 15, "eval_count": 4,
    }
    return http


@pytest.mark.parametrize("local_first", [True, False])
def test_stage_isolation(local, local_first):
    client = ai.AIClient(progress=False)
    assert ai.is_configured("writing")
    def verify():
        assert isinstance(client.provider_for(ai.resolve("writing")), GlimmerProvider)
    def review():
        assert isinstance(client.provider_for(ai.resolve("review")), OpenAIProvider)
    for check in ([verify, review, verify] if local_first else [review, verify, review]):
        check()
    assert client.json("original evidence", stage="writing", schema=Draft).summary == "approved"
    args, kwargs = local.post.call_args
    assert args == ("http://127.0.0.1:11434/api/chat",)
    assert not kwargs["allow_redirects"] and not local.trust_env
    data = kwargs["json"]
    assert not data["truncate"] and data["model"] == MODEL
    assert ai.HOUSE_RULES in data["messages"][0]["content"]
    assert data["messages"][1]["content"] == "original evidence"
    assert data["format"]["required"] == ["summary"]


@pytest.mark.parametrize("stage", ["embedding", "asr", "decisions", "document", "rag"])
def test_incompatible_stages_are_not_redirected(stage, monkeypatch):
    monkeypatch.setenv(stage.upper() + "_AI_PROVIDER", "ollama")
    with pytest.raises(ai.AIConfigError):
        ai.resolve(stage)


def test_no_fallback_or_silent_truncation(local, monkeypatch):
    client = ai.AIClient(progress=False)
    with pytest.raises(ai.AIResponseError):
        client.text("x" * 1048576, stage="writing")
    local.post.assert_not_called()
    local.post.return_value.json.return_value["done_reason"] = "length"
    with pytest.raises(ai.AIResponseError):
        client.text("test", stage="writing")
    local.post.return_value.status_code = 307
    with pytest.raises(ai.AIResponseError):
        client.text("test", stage="writing")
    monkeypatch.setenv("WRITING_AI_MODEL", "unexpected:cloud")
    with pytest.raises(ai.AIConfigError):
        client.text("test", stage="writing")
    assert local.post.call_count == 2


def test_staff_worker_is_fixed_destination_and_deadline(local):
    data = dict(model=MODEL, system="rules", prompt="check this", url="https://invalid.example",
                jsonSchema={"name": "draft", "schema": Draft.model_json_schema()})
    assert staff_worker.infer(data, 0) == {"error": True}
    assert staff_worker.infer({**data, "model": "other"}, 10) == {"error": True}
    local.post.assert_not_called()
    assert staff_worker.infer(data, 60) == dict(text='{"summary":"approved"}', inputTokens=15, outputTokens=4)
    args, kwargs = local.post.call_args
    assert args[0] == "http://127.0.0.1:11434/api/chat"
    assert kwargs["timeout"] == (5, 60)


def test_local_summary_correction_does_not_change_the_record(monkeypatch):
    from types import SimpleNamespace
    from pipeline.ingestion.ai_refiner import _check_local_draft
    from pipeline.ingestion import summary

    item = SimpleNamespace(motions=["original"])
    draft = SimpleNamespace(items=[item], summary="- An annual grant.")
    check = MagicMock(side_effect=[["No recurring grant"], []])
    monkeypatch.setattr(summary, "check_summary", check)
    rewrite = MagicMock(return_value="- A one-time grant.")
    monkeypatch.setattr(ai, "text", rewrite)
    result = _check_local_draft(draft, "", "minutes", "", False)
    assert result.summary == "- A one-time grant."
    assert item.motions == ["original"]
    assert rewrite.call_args.kwargs["stage"] == "extraction"
    assert [c.kwargs["stage"] for c in check.call_args_list] == ["extraction", "extraction"]


def test_bad_rewrite_or_invented_agenda_vote_is_held(monkeypatch):
    from types import SimpleNamespace
    from pipeline.ingestion.ai_refiner import _check_local_draft
    from pipeline.ingestion import summary

    draft = SimpleNamespace(items=[SimpleNamespace(motions=["voted"])], summary="unsupported",
                            status="Planned", attendees=[], chair_person_name=None)
    monkeypatch.setattr(summary, "check_summary", lambda *a, **kw: ["not in the minutes"])
    rewrite = MagicMock(return_value="still wrong")
    monkeypatch.setattr(ai, "text", rewrite)
    with pytest.raises(ai.AIResponseError):
        _check_local_draft(draft, "agenda", "", "", True)
    rewrite.assert_not_called()
    with pytest.raises(ai.AIResponseError):
        _check_local_draft(draft, "", "minutes", "", False)
    rewrite.assert_called_once()


def test_large_meeting_supplies_the_wire_shape_and_keeps_the_end(local):
    from pipeline.ingestion.ai_refiner import MeetingRefinement
    from pipeline.ai.providers.base import TextPart
    adapter = GlimmerProvider()
    schema = adapter.schema_for(MeetingRefinement, "MeetingRefinement")
    text = "minutes " * 40000 + "last motion"
    adapter.generate(model=MODEL, system="records", content=[TextPart(text)], schema=schema, timeout=600)
    data = local.post.call_args.kwargs["json"]
    assert data["think"] is False and data["options"]["num_ctx"] >= len(text)
    assert data["messages"][1]["content"] == text
    assert '"motion_source_quote"' in data["messages"][0]["content"]
    assert data["format"] == schema.schema


def test_meeting_override_is_local_through_repair_without_switching_other_jobs(monkeypatch):
    from types import SimpleNamespace
    from pipeline.ingestion import ai_refiner, summary

    monkeypatch.setenv("EXTRACTION_AI_PROVIDER", "openai")
    monkeypatch.setenv("MEETING_EXTRACTION_AI_PROVIDER", "ollama")
    monkeypatch.setenv("MEETING_EXTRACTION_AI_MODEL", MODEL)
    assert ai.resolve("extraction").provider == "openai"
    assert ai.resolve("meeting_extraction").model == MODEL
    motion = "THAT Council ask staff to bring back a bylaw to repeal the fee."
    draft = SimpleNamespace(items=[SimpleNamespace(motions=[motion])], summary="- Repealed the fee.")
    generate = MagicMock(return_value=draft)
    monkeypatch.setattr(ai, "json", generate)
    check = MagicMock(side_effect=[["Only a draft was requested"], []])
    monkeypatch.setattr(summary, "check_summary", check)
    rewrite = MagicMock(return_value="- Asked staff to draft a bylaw to repeal the fee.")
    monkeypatch.setattr(ai, "text", rewrite)

    result = ai_refiner.refine_meeting_data("", motion, "Motion carried.")
    assert result.summary == rewrite.return_value
    assert result.items[0].motions == [motion]
    assert "bring back a bylaw" in generate.call_args.kwargs["system"]
    assert check.call_count == 2
    for call in [generate.call_args, *check.call_args_list, rewrite.call_args]:
        assert call.kwargs["stage"] == "meeting_extraction"


def test_no_fallback_for_invalid_meeting_model(monkeypatch):
    from pipeline.ingestion.ai_refiner import refine_meeting_data

    monkeypatch.setenv("MEETING_EXTRACTION_AI_PROVIDER", "ollama")
    monkeypatch.setenv("MEETING_EXTRACTION_AI_MODEL", "invalid:cloud")
    generate = MagicMock()
    monkeypatch.setattr(OpenAIProvider, "generate", generate)
    assert refine_meeting_data("An agenda", "", "") is None
    generate.assert_not_called()


@pytest.mark.skipif(os.getenv("RUN_GLIMMER_REPLAY") != "1", reason="requires local Glimmer")
@pytest.mark.parametrize(("motion", "claim", "wrong"), [
    ("bring back a bylaw to repeal the fee", "Directed staff to repeal the fee.", True),
    ("bring back a bylaw to repeal the fee", "Asked staff to bring back a bylaw to repeal the fee.", False),
    ("return with options to fund a library", "Approved funding for a library.", True),
])
def test_local_decision_stage_replay(monkeypatch, motion, claim, wrong):
    from pipeline.ai.config import meeting_stage
    from pipeline.ingestion.summary import check_summary

    monkeypatch.setenv("MEETING_EXTRACTION_AI_PROVIDER", "ollama")
    monkeypatch.setenv("MEETING_EXTRACTION_AI_MODEL", MODEL)
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    minutes = f"THAT Council direct staff to {motion}. Motion CARRIED."
    problems = check_summary("- " + claim, "", minutes, "", stage=meeting_stage())
    assert bool(problems) is wrong, problems
