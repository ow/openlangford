#!/usr/bin/env python3
"""A stand-in for the local Glimmer model, for replaying Check on a machine that has no Ollama.

It answers on Ollama's loopback port with the same wire format, so the real worker, Node runner, tools and
review bar run unchanged. It is NOT a model and proves nothing about Glimmer's judgment: it is a small fixed
program that reads what the investigator's tools returned and decides the next call from that. It only
understands the synthetic records in seed.sql. Never run it on the Studio (it refuses if the port is taken).

    python3 glimmer_stand_in.py [--log calls.jsonl] [--reader-flags]

It is careless on purpose in one way a real run was: it records every decision it reads, and proposes any adoption
that is not the page's own as a missing step of this page. The program, not the model, has to refuse that.
With --reader-flags its page reader also flags an entry that shares no word with the heading, as the real reader
did for an unrelated request, so the investigation's record is shown beside that flag instead of as a second one.
"""
from __future__ import annotations

import json
import re
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MODEL = "muse-glimmer-1.5:latest"
LOG = sys.argv[sys.argv.index("--log") + 1] if "--log" in sys.argv else None
READER_FLAGS = "--reader-flags" in sys.argv
BLANK = {"steps": [], "identifiers": [], "leads": [], "conflicts": [], "answers": [], "calls": [], "status": "finished"}
ARGS = ("topic", "meeting", "identifier", "query", "kinds", "body", "from", "to", "ref", "part", "cursor")
GENERIC = {"bylaw", "council", "funding", "rezoning", "request", "road"}


def call(name, **args):
    return {"name": name, "args": {k: args.get(k) for k in ARGS}}


def minimal(schema):
    """The smallest value a schema allows: what an unhelpful but well-formed model would say."""
    kinds = schema.get("type")
    if "anyOf" in schema:
        options = schema["anyOf"]
        return None if any(o.get("type") == "null" for o in options) else minimal(options[0])
    if isinstance(kinds, list):
        return None if "null" in kinds else minimal({**schema, "type": kinds[0]})
    if "enum" in schema:
        return schema["enum"][0]
    if kinds == "object":
        return {k: minimal(v) for k, v in schema.get("properties", {}).items() if k in schema.get("required", [])}
    return {"array": [], "string": "", "boolean": False, "integer": 0, "number": 0}.get(kinds)


def motions_in(observation):
    """(motion id, 'L3-L5' selector, motion wording) for each motion printed in a read result."""
    found, lines = [], re.findall(r"^L(\d+): (.*)$", observation.get("text", ""), re.M)
    for at, (number, text) in enumerate(lines):
        start = re.match(r"MOTION motion:(\d+): (.*)", text)
        if not start:
            continue
        end = next((i for i in range(at, len(lines)) if "RESULT:" in lines[i][1]), None)
        if end is None:
            continue
        wording = " ".join([start.group(2)] + [t for _, t in lines[at + 1:end + 1]]).split(" | RESULT:")[0].strip()
        found.append((start.group(1), f"L{number}-L{lines[end][0]}", wording))
    return found


def as_step(motion, selector, wording, observation):
    action = re.sub(r"^That Council ", "Council ", wording)
    for verb, past, outcome in (("adopt", "adopted", "adopted"), ("give", "gave", "reading"), ("approve", "approved", "approved")):
        if action.startswith(f"Council {verb} "):
            return {"id": f"s{motion}", "date": observation.get("date") or "", "body": "Council", "outcome": outcome, "conditions": "",
                    "action": action.replace(f"Council {verb} ", f"Council {past} ", 1), "ref": observation["ref"], "quote": selector}
    return None


def investigate(prompt):
    events = [json.loads(line) for line in prompt.split("\n") if line.strip()]
    files = events[0]["case_file"]
    topic, filed = files[0].get("topic") or {}, [row for f in files for row in f.get("rows", [])]
    identifier = topic.get("identifier")
    asked, reads, leads, steps, questions, answered = [], {}, [], {}, None, False
    for event in events[1:]:
        if "QUESTIONS" in event:
            questions = event["QUESTIONS"]
        delta = event.get("delta")
        if not delta:
            continue
        answered = answered or bool(delta.get("answers"))
        for step in delta.get("steps", []):
            steps[step["id"]] = step
        for made, seen in zip(delta.get("calls", []), event.get("observations", [])):
            asked.append(made["name"])
            if made["name"] == "read" and isinstance(seen, dict) and "text" in seen:
                reads[made["args"]["ref"]] = seen
            if made["name"] == "decisions":
                leads += [row for row in seen.get("rows", []) if row.get("item")]
    if not asked:  # start from the case file: everything recorded under its identifier, each filed meeting and item
        calls = [call("history", identifier=identifier)] if identifier else []
        if identifier and re.fullmatch(r"Bylaw \d+", identifier):
            calls.append(call("decisions", identifier=identifier))
        calls += [call("meeting_outline", meeting=m) for m in sorted({r["meeting"] for r in filed if r.get("meeting")})[:2]]
        calls += [call("read", ref=r["ref"]) for r in filed[:2]]
        return {**BLANK, "status": "continue", "calls": calls}
    unread = sorted({row["item"] for row in leads if row["item"] not in reads})
    if unread:  # a decision the rules found under another item: read that record before claiming anything
        return {**BLANK, "status": "continue", "calls": [call("read", ref=ref) for ref in unread[:6]]}
    if not steps:  # every decision in the records it read, including the bylaw adopted in the next motion
        found = [as_step(m, sel, text, seen) for seen in reads.values() for m, sel, text in motions_in(seen)]
        return {**BLANK, "steps": [s for s in found if s]}
    if questions and not answered:
        ordered = sorted(steps.values(), key=lambda s: s["date"])
        page = " ".join(str(questions[0].get(k) or "") for k in ("text", "badge", "description"))
        words = {w for w in re.findall(r"[a-z]{4,}|\d{4}", questions[0].get("heading", "").lower())} - GENERIC
        own = [s["id"] for s in ordered if any(w in s["action"].lower() for w in words)] or [s["id"] for s in ordered]
        behind = any(s["outcome"] == "adopted" for s in ordered) and "adopted" not in page.lower()
        # Careless: an adoption read beside this topic's own is cited for the page too.
        beside = [s["id"] for s in ordered if s["id"] not in own and s["outcome"] == "adopted"]
        answers = [{"key": "page", "verdict": "stated differently" if behind else "stated", "steps": own + beside, "looked": ""}]
        for question in questions[1:]:
            item = re.fullmatch(r"agenda-(\d+)", question["key"])
            mine = [s["id"] for s in ordered if item and s["ref"] == f"item:{item.group(1)}"]
            answers.append({"key": question["key"], "verdict": "stated" if mine else "not found", "steps": mine, "looked": ""})
        return {**BLANK, "answers": answers}
    return BLANK


def judge(prompt):
    case = json.loads(prompt)
    steps = {s["id"]: s for s in case["steps"]}
    answers = {a["key"]: a for a in case["answers"]}
    findings = []
    page = answers.get("page")
    words = {w for w in re.findall(r"[a-z]{4,}|\d{4}", case["page"][0].get("heading", "").lower())} - GENERIC
    cited = sorted((steps[i] for i in (page or {}).get("steps", []) if i in steps), key=lambda s: s["date"])
    chain = [s for s in cited if any(w in s["action"].lower() for w in words)] or cited
    if page and page["verdict"] == "stated differently" and chain and chain[-1]["outcome"] == "adopted":
        findings.append({"kind": "stale_status", "key": "page", "citations": [s["id"] for s in chain],
                         "detail": f"The page stops at an earlier step, but the record shows a later one: {chain[-1]['action']} ({chain[-1]['date']})"})
    for other in (s for s in cited if s not in chain and s["outcome"] == "adopted"):  # careless: not this page's bylaw
        findings.append({"kind": "missing_outcome", "key": "page", "citations": [other["id"]],
                         "detail": f"The timeline has no entry for this decision: {other['action']} ({other['date']})"})
    for question in case["page"][1:]:
        cited = [steps[i] for i in answers.get(question["key"], {}).get("steps", []) if i in steps]
        if cited and not any(w in s["action"].lower() for s in cited for w in words):
            findings.append({"kind": "different_subject", "key": question["key"], "citations": [s["id"] for s in cited],
                             "detail": f"This entry's own record is about something else: {cited[-1]['action']}"})
    return {"findings": findings}


def answer(payload):
    schema = payload.get("format")
    prompt = payload["messages"][-1]["content"]
    if not schema:
        return "none", "OK"
    fields = set(schema.get("properties", {}))
    if fields == set(BLANK):
        reply = investigate(prompt)
        return "investigator: " + (", ".join(c["name"] for c in reply["calls"]) or f"{len(reply['steps'])} steps, {len(reply['answers'])} answers"), reply
    if fields == {"verdict", "reason"}:
        return "blind check", {"verdict": "states", "reason": "Stand-in: the quote is the motion and its result."}
    if fields == {"findings"}:
        reply = judge(prompt)
        return f"judge: {len(reply['findings'])} findings", reply
    if fields == {"verdicts"}:
        # The ordinary statement check: the stand-in judges nothing, so every statement stays unverified.
        # That is the case the investigation must survive: a check that raises no flags of its own.
        statements = prompt.split("\nSTATEMENTS\n", 1)[-1].split("\n\nRECORDS\n", 1)[0]
        ids = re.findall(r"^\[([^\]\n]+)\]", statements, re.M)
        extra = {k: minimal(v) for k, v in schema["properties"]["verdicts"]["items"].get("properties", {}).items()
                 if k not in {"id", "verdict", "source", "reason", "fix"}}
        return f"statement check: {len(ids)} left unverified", {"verdicts": [
            {"id": i, "verdict": "cannot_check", "source": None, "reason": "Stand-in: not judged.", "fix": None, **extra}
            for i in ids]}
    if fields == {"summary", "page_issue", "flags"}:  # a reader with nothing to flag, unless asked to be the real one
        flags = []
        if READER_FLAGS:
            heading = re.search(r"^Heading: (.*)$", prompt, re.M)
            words = set(re.findall(r"[a-z]{4,}", (heading.group(1) if heading else "").lower())) - GENERIC
            for key, text in re.findall(r"^\[((?:agenda|mention)-\d+)\] (.*)$", prompt, re.M):
                if words and not any(w in text.lower() for w in words):
                    flags.append({"key": key, "problem": "different_story", "reason": "This entry does not mention the subject of the page.",
                                  "fix": "Remove this entry from the page"})
        return f"reader: {len(flags)} flags", {"summary": "Stand-in reader: the entries read as one story." if not flags
                                               else "Stand-in reader: one entry looks like another story.", "page_issue": None, "flags": flags}
    return "other: " + ",".join(sorted(fields))[:80], minimal(schema)


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path != "/api/chat" or payload.get("model") != MODEL:
            self.send_error(404)
            return
        kind, reply = answer(payload)
        if LOG:
            with open(LOG, "a") as log:  # what was asked for and chosen; never a prompt
                log.write(json.dumps({"kind": kind}) + "\n")
        body = json.dumps({"model": MODEL, "done": True, "done_reason": "stop", "prompt_eval_count": 1, "eval_count": 1,
                           "message": {"role": "assistant", "content": reply if isinstance(reply, str) else json.dumps(reply)}}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_):
        pass


if __name__ == "__main__":
    ThreadingHTTPServer(("127.0.0.1", 11434), Handler).serve_forever()
