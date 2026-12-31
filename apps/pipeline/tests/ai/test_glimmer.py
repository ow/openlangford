"""Local generation must not cross the paid-provider boundary in either direction."""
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
