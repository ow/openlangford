"""Local, text-only generation. Never send a prompt to an alternate host or model."""
from __future__ import annotations

import json

import requests

from pipeline.ai.errors import AIConfigError, AIResponseError
from pipeline.ai.providers.base import GenerateResult, TextPart, Usage
from pipeline.ai.providers.openai import OpenAIProvider

MODEL = "muse-glimmer-1.5:latest"
CONTEXT = 1_048_576
OUTPUT = 32_768


class GlimmerProvider:
    name = "ollama"

    def schema_for(self, schema, name):
        # Same strict wire schema, including required nullable properties. No SDK call.
        return OpenAIProvider().schema_for(schema, name)

    def is_transient(self, exc):
        return isinstance(exc, requests.ConnectionError) and not isinstance(exc, requests.Timeout)

    def generate(self, *, model, system, content, schema, timeout):
        if model != MODEL or len(content) != 1 or not isinstance(content[0], TextPart):
            raise AIConfigError("Glimmer requires the local text model and one text input")
        prompt = content[0].text
        # Grammar alone leaves the model guessing field order and padding
        # whitespace on long transcripts. Show it the exact wire schema.
        meeting = schema is not None and schema.name == "MeetingRefinement"
        if meeting:
            system += (
                "\nReturn one compact JSON object. No indentation or padding. Follow this schema and field order; "
                "use concise evidence, exact item numbers with no spaces, null and [] for unavailable data. "
                "Do not repeat the schema.\n" + json.dumps(schema.schema, ensure_ascii=False, separators=(",", ":"))
            )
        # A byte per token upper bound plus template overhead; never truncate evidence.
        required = len(system.encode()) + len(prompt.encode()) + OUTPUT + 2048
        if schema and not meeting:
            required += len(json.dumps(schema.schema).encode())
        if required > CONTEXT:
            raise AIResponseError("Input too large to guarantee complete Glimmer context")
        payload = {
            "model": MODEL, "stream": False, "think": False if meeting else "low", "truncate": False,
            "messages": [{"role": "system", "content": system}, {"role": "user", "content": prompt}],
            "options": {"temperature": 0, "num_ctx": 1 << (required - 1).bit_length(), "num_predict": OUTPUT},
        }
        if schema:
            payload["format"] = schema.schema
        with requests.Session() as session:
            session.trust_env = False
            response = session.post("http://127.0.0.1:11434/api/chat", json=payload,
                                    timeout=(5, timeout), allow_redirects=False)
            if response.status_code != 200:
                raise AIResponseError(f"Local Glimmer returned HTTP {response.status_code}")
            data = response.json()
        if data.get("done") is not True or data.get("done_reason") != "stop" or data.get("model") != MODEL:
            raise AIResponseError("Incomplete or unexpected local Glimmer response")
        text = data["message"]["content"]
        if not isinstance(text, str) or not text.strip():
            raise AIResponseError("Empty local Glimmer response")
        return GenerateResult(text=text, usage=Usage(data.get("prompt_eval_count"), data.get("eval_count")))

    def _unsupported(self, **kwargs):
        raise AIConfigError("Glimmer only supports text generation")

    embed = decide = transcribe = _unsupported
