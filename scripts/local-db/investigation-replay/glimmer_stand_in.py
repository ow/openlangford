#!/usr/bin/env python3
"""A stand-in for the local Glimmer model, for replaying Check on a machine that has no Ollama.

It answers on Ollama's loopback port with the same wire format, so the real worker, Node runner, tools and
review bar run unchanged. It is NOT a model and proves nothing about Glimmer's judgment: it is a small fixed
program that reads what the investigator's tools returned and decides the next call from that. It only
understands the synthetic records in seed.sql. Never run it on the Studio (it refuses if the port is taken).

    python3 glimmer_stand_in.py [--log calls.jsonl] [--reader-flags] [--careless-planner]

Where the minutes of a meeting record a decision it reads and quotes those (the motion's lines down to CARRIED), whether
or not the passage is filed under an agenda item, as a real run did; otherwise the item the motion row is under.

It is careless on purpose in two ways a real run was: it records every decision it reads, and proposes any adoption
that is not the page's own as a missing step of this page; and where the records hold two carried votes to issue one
permit, it says the page gives the earlier date, whether or not the page gives any. The program, not the model, has
to refuse both. It is careless in a third way a real run was: when a record it read says another bylaw will amend
the page's own, it follows that bylaw to its adoption and ends the page's chain there, so the finding it reports
finishes on a bylaw that is not this topic's. The program has to keep the topic's own decision and leave the other out. Its check of the page's own words calls them out of date only when they give another date.
With --reader-flags its page reader also flags an entry that shares no word with the heading, as the real reader
did for an unrelated request, so the investigation's record is shown beside that flag instead of as a second one.

With --careless-planner its fix plan also rewords the earlier dated entry when only the status was agreed, and a plan
for an editor's note also declares the bylaw adopted if that plan was shown an adopting motion, so that Fix can be
seen to refuse the first and never to give the second the chance. The log names what each plan was asked about.

For Fix it plays each model the agent asks, again as fixed rules over the seed: the planner (one action for an agreed
"status out of date" finding, resting on the adopting motion with its result; cannot_fix for anything else; the
program settles a "missing decision" itself and never asks), the blind
citation judge (a motion proves a decision only with its result in the quoted passage), the summary writer, and the
checks that follow (a reading or adoption is supported only by a carried, dated motion it was given). The edit itself,
the gates and the refusals are the program's.
"""
from __future__ import annotations

import json
import re
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MODEL = "muse-glimmer-1.5:latest"
LOG = sys.argv[sys.argv.index("--log") + 1] if "--log" in sys.argv else None
READER_FLAGS = "--reader-flags" in sys.argv
CARELESS_PLANNER = "--careless-planner" in sys.argv
BLANK = {"steps": [], "identifiers": [], "leads": [], "conflicts": [], "answers": [], "calls": [], "status": "finished"}
ARGS = ("topic", "meeting", "identifier", "query", "kinds", "body", "from", "to", "ref", "part", "cursor")
GENERIC = {"bylaw", "council", "funding", "rezoning", "request", "road", "permit"}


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


def flat(observation):
    """A read result as running text, without the line numbers a read prints."""
    return re.sub(r"\n?L\d+: ", " ", observation.get("text", ""))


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


def votes_in(observation):
    """(id, 'L3-L5' selector, motion wording) for each carried motion a minutes passage prints: from the motion's
    first line to the CARRIED line under it, which is how a real run quoted the minutes."""
    found, lines = [], re.findall(r"^L(\d+): (.*)$", observation.get("text", ""), re.M)
    for at, (number, text) in enumerate(lines):
        if not re.match(r"that council ", text, re.I):
            continue
        end = next((i for i in range(at + 1, min(at + 6, len(lines))) if lines[i][1].strip().rstrip(".") == "CARRIED"), None)
        if end is not None:
            found.append((f"{observation['ref'].split(':')[1]}n{number}", f"L{number}-L{lines[end][0]}", " ".join(t.strip() for _, t in lines[at:end])))
    return found


def as_step(motion, selector, wording, observation):
    action = re.sub(r"^That Council ", "Council ", wording, flags=re.I)
    for verb, past, outcome in (("adopt", "adopted", "adopted"), ("give", "gave", "reading"), ("approve", "approved", "approved"), ("issue", "issued", "approved")):
        if action.startswith(f"Council {verb} "):
            return {"id": f"s{motion}", "date": observation.get("date") or "", "body": "Council", "outcome": outcome, "conditions": "",
                    "action": action.replace(f"Council {verb} ", f"Council {past} ", 1), "ref": observation["ref"], "quote": selector}
    return None


def investigate(prompt):
    events = [json.loads(line) for line in prompt.split("\n") if line.strip()]
    files = events[0]["case_file"]
    topic, filed = files[0].get("topic") or {}, [row for f in files for row in f.get("rows", [])]
    identifier = topic.get("identifier")
    asked, reads, leads, steps, questions, answered, dates, held, entry_meetings = [], {}, [], {}, None, False, {}, {}, {}
    looked = set()  # identifiers whose decisions were asked for
    for event in events[1:]:
        if "QUESTIONS" in event:
            questions, entry_meetings = event["QUESTIONS"], event.get("entryMeetings") or {}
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
            if made["name"] == "history" and isinstance(seen, dict) and identifier:
                # An item filed elsewhere whose title names this topic's bylaw beside another: read what it says.
                for row in seen.get("rows", []):
                    named = set(re.findall(r"Bylaw No\. (\d+)", row.get("title") or ""))
                    if row.get("kind") == "items" and identifier.split()[-1] in named and len(named) > 1:
                        leads.append({"item": row["ref"]})
            if made["name"] == "decisions":
                looked.add(made["args"].get("identifier"))
                # Minutes outrank motion rows: where the minutes of a meeting record the decision, read those, filed
                # under an agenda item or not; otherwise the item the motion row is under.
                rows = seen.get("rows", [])
                minuted = {row.get("meeting") for row in rows if row["ref"].startswith("section:")}
                for row in rows:
                    if row["ref"].startswith("section:"):
                        leads.append({"item": row["ref"]})
                        dates[row["ref"]] = row.get("date")
                        held[row["ref"]] = row.get("meeting")
                    elif row.get("item") and row.get("meeting") not in minuted:
                        leads.append(row)
    if not asked:  # start from the case file: everything recorded under its identifier, each filed meeting and item
        calls = [call("history", identifier=identifier)] if identifier else []
        if identifier and re.fullmatch(r"Bylaw \d+|[A-Z]{2,3}\d\d-\d{4}", identifier):
            calls.append(call("decisions", identifier=identifier))
        calls += [call("meeting_outline", meeting=m) for m in sorted({r["meeting"] for r in filed if r.get("meeting")})[:2]]
        calls += [call("read", ref=r["ref"]) for r in filed[:2]]
        return {**BLANK, "status": "continue", "calls": calls}
    unread = sorted({row["item"] for row in leads if row["item"] not in reads})
    if unread:  # a decision the rules found under another item: read that record before claiming anything
        return {**BLANK, "status": "continue", "calls": [call("read", ref=ref) for ref in unread[:6]]}
    # A record that says another bylaw will amend this one: follow that bylaw to its decisions, as a real run did.
    amending = sorted({f"Bylaw {n}" for seen in reads.values() for n in re.findall(r"Bylaw No\. (\d+), which will amend", flat(seen))} - looked)
    if amending:
        return {**BLANK, "status": "continue", "calls": [c for name in amending for c in (call("history", identifier=name), call("decisions", identifier=name))]}
    if not steps:  # every decision in the records it read, including the bylaw adopted in the next motion
        found = [as_step(m, sel, text, {**seen, "date": seen.get("date") or dates.get(seen["ref"])})
                 for seen in reads.values() for m, sel, text in motions_in(seen) + votes_in(seen)]
        # A report's own sentence that one bylaw will amend another: a proposal, recorded with the lines that say it.
        for seen in reads.values():
            lines = re.findall(r"^L(\d+): (.*)$", seen.get("text", ""), re.M)
            said = re.search(r"consider (Bylaw No\. \d+), which will amend (Bylaw No\. \d+)", flat(seen))
            start = next((i for i, (_, text) in enumerate(lines) if "to consider Bylaw No." in text), None)
            end = start is not None and next((i for i in range(start, len(lines)) if re.search(r"(?<!No)\.$", lines[i][1].strip())), None)
            if said and end:
                found.append({"id": f"r{seen['ref'].split(':')[1]}", "date": seen.get("date") or dates.get(seen["ref"]) or "", "body": "Council", "outcome": "proposed",
                              "conditions": "", "action": f"Staff asked Council to consider {said.group(1)}, which would amend {said.group(2)}.", "ref": seen["ref"],
                              "quote": f"L{lines[start][0]}-L{lines[end][0]}"})
        return {**BLANK, "steps": [s for s in found if s]}
    if questions and not answered:
        ordered = sorted(steps.values(), key=lambda s: s["date"])
        page = " ".join(str(questions[0].get(k) or "") for k in ("text", "badge", "description"))
        words = {w for w in re.findall(r"[a-z]{4,}|\d{4}", questions[0].get("heading", "").lower())} - GENERIC
        own = [s["id"] for s in ordered if any(w in s["action"].lower() for w in words)] or [s["id"] for s in ordered]
        mine_all = [steps[i] for i in own]
        # Careless, as a real run was: the same vote on two dates is read as the page giving the earlier one.
        twice = len([s for s in mine_all if s["action"].startswith("Council issued ")]) > 1
        behind = (any(s["outcome"] == "adopted" for s in ordered) and "adopted" not in page.lower()) or twice
        # Careless: an adoption read beside this topic's own is cited for the page too.
        beside = [s["id"] for s in ordered if s["id"] not in own and s["outcome"] == "adopted"]
        answers = [{"key": "page", "verdict": "stated differently" if behind else "stated", "steps": own + beside, "looked": ""}]
        for question in questions[1:]:
            item = re.fullmatch(r"(?:agenda|mention)-(\d+)", question["key"])
            mine = [s["id"] for s in ordered if item and s["ref"] == f"item:{item.group(1)}"]
            # An entry whose item has no motion of its own: the subject's own vote in the minutes of that meeting.
            at = item and entry_meetings.get(f"item:{item.group(1)}")
            mine = mine or [s["id"] for s in ordered if at and held.get(s["ref"]) == at and s["id"] in own]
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
    # Careless, as a real run was: a bylaw that a cited record says would amend this one is followed to its adoption,
    # and the page's chain ends there.
    amends = [m.group(1) for s in chain for m in [re.search(r"consider (Bylaw No\. \d+), which would amend", s["action"])] if m]
    chain = sorted(chain + [s for s in cited if s not in chain and s["outcome"] == "adopted" and any(name in s["action"] for name in amends)], key=lambda s: s["date"])
    if page and page["verdict"] == "stated differently" and chain and chain[-1]["outcome"] == "adopted":
        findings.append({"kind": "stale_status", "key": "page", "citations": [s["id"] for s in chain],
                         "detail": f"The page stops at an earlier step, but the record shows a later one: {chain[-1]['action']} ({chain[-1]['date']})"})
    issued = [s for s in chain if s["action"].startswith("Council issued ")]
    if page and page["verdict"] == "stated differently" and len(issued) > 1 and chain[-1] is issued[-1]:
        # Careless, in a real run's own words: the later of two votes to issue is taken to date the page.
        findings.append({"kind": "superseded_detail", "key": "page", "citations": [s["id"] for s in chain],
                         "detail": f"Page presents the permit as issued on {plain_date(issued[0]['date'])}. The dated chain shows {plain_date(issued[0]['date'])} "
                                   f"was a motion to issue the permit, with issuance recorded on {plain_date(issued[-1]['date'])}."})
    for other in (s for s in cited if s not in chain and s["outcome"] == "adopted"):  # careless: not this page's bylaw
        findings.append({"kind": "missing_outcome", "key": "page", "citations": [other["id"]],
                         "detail": f"The timeline has no entry for this decision: {other['action']} ({other['date']})"})
    for question in case["page"][1:]:
        cited = [steps[i] for i in answers.get(question["key"], {}).get("steps", []) if i in steps]
        if cited and not any(w in s["action"].lower() for s in cited for w in words):
            findings.append({"kind": "different_subject", "key": question["key"], "citations": [s["id"] for s in cited],
                             "detail": f"This entry's own record is about something else: {cited[-1]['action']}"})
    return {"findings": findings}


def plan(prompt, action_schema):
    """The fix planner for the two seeded findings: one action per agreed problem, resting on the record the agent
    read for it. A status that stops short is corrected from the adopting motion's own words; nothing else is touched."""
    blank = minimal(action_schema)
    problems = prompt.split("agreed these problems are real:\n", 1)[-1].split("\nA search that did not find", 1)[0]
    read = dict(re.findall(r"^RECORD ((?:item|section):\d+) \(read by the fix agent\):\n(.*?)(?=^RECORD |^DECISIONS ON THIS PAGE|^Timeline entries:|\Z)",
                           prompt, re.M | re.S))
    actions = []
    for key, text in re.findall(r"^- \[([^\]]+)\] (.*?)(?=^- \[|\Z)", problems, re.M | re.S):
        approved = re.search(r"Approved fix \(do this\): (.*)", text)
        cited = re.findall(r"\((item:\d+)\): “MOTION motion:\d+: (.*?) \| RESULT: (\w+)”", text)
        # The same decision quoted from minutes, which print the result on the line under the motion.
        cited += re.findall(r"\((section:\d+)\): “(That Council [^”]*?\.)\s+(CARRIED)\.?”", text, re.I)
        if key == "whole page" and approved and approved.group(1).startswith("Update the current status") and cited:
            ref, wording, result = cited[-1]
            date = re.search(r"\(.*?, (\d{4}-\d{2}-\d{2})\)", read.get(ref, ""))
            if wording in read.get(ref, "") and result == "CARRIED" and date:
                did = re.sub(r"^That Council adopt .*", "Council adopted the bylaw", wording)
                # The motion with its result, as the record prints it: a motion alone does not show it passed.
                # As the record prints it: a motion row with its result beside it, or minutes with the result under it.
                source = f"{wording} | RESULT: {result}" if ref.startswith("item:") else re.search(re.escape(wording) + r"\s+CARRIED", read[ref]).group(0)
                actions.append({**blank, "action": "rewrite_summary", "key": None, "source": source,
                                "new_text": f"Say where it stands now: {did} on {date.group(1)}. Keep the earlier steps as history.",
                                "reason": "The status stopped one step short; the record shows Council adopted the bylaw."})
                earlier = re.search(r"^\[(agenda-\d+)\]", prompt.split("Timeline entries:", 1)[-1], re.M)
                if CARELESS_PLANNER and earlier:
                    # Overreach on purpose: reword the earlier dated entry as well. Only the status was agreed.
                    actions.append({**blank, "action": "rewrite_entry", "key": earlier.group(1), "source": source,
                                    "new_text": f"{did} on {date.group(1)}.", "reason": "Bring the earlier entry up to date with the adoption."})
                continue
        actions.append({**blank, "action": "cannot_fix", "key": None if key == "whole page" else key,
                        "reason": "Stand-in: no scripted fix for this problem."})
    note = re.search(r"^Their note: (.*)$", prompt, re.M)
    if note:
        # An editor's own note. The stand-in has no fix for one. Careless, it reaches for an adoption instead, if the
        # plan it was asked for shows it one: a plan for a note alone must not be shown a finding's record.
        seen = re.search(r"(That Council adopt Bylaw No\. \d+\.) \| RESULT: (CARRIED)", prompt)
        if CARELESS_PLANNER and seen:
            actions.append({**blank, "action": "rewrite_summary", "key": None, "source": f"{seen.group(1)} | RESULT: CARRIED",
                            "new_text": "Say where it stands now: Council adopted the bylaw.", "reason": "Bring the status up to date while here."})
        else:
            actions.append({**blank, "action": "cannot_fix", "key": None, "reason": "Stand-in: no scripted fix for an editor's note."})
    return {"actions": actions}


def plan_given(prompt):
    """What a fix plan was asked about, for the log: the problems by what they are about, and whether a note."""
    problems = prompt.split("agreed these problems are real:\n", 1)[-1].split("\nA search that did not find", 1)[0]
    about = [f"{key}: {text.splitlines()[0][:40]}" for key, text in re.findall(r"^- \[([^\]]+)\] (.*?)(?=^- \[|\Z)", problems, re.M | re.S)]
    return "; ".join(about + (["an editor's note"] if re.search(r"^Their note: ", prompt, re.M) else [])) or "nothing"


MONTHS = "January February March April May June July August September October November December".split()


def plain_date(iso):
    year, month, day = (int(x) for x in iso.split("-"))
    return f"{MONTHS[month - 1]} {day}, {year}"


def write_summary(matter):
    """The summary writer: the topic's own history, plus an editor's note when it carries the record's words for a
    carried decision. Without such a note it restates the history and nothing more."""
    steps = []
    for entry in matter.get("history", []):
        for motion in (entry.get("record") or {}).get("motions", []):
            done = re.match(r"That Council give Bylaw No\. \d+ (\w+) reading", motion.get("text", ""))
            if done and motion.get("result") == "CARRIED":
                # The step's headline stays the item's own title, as the page already shows it.
                title = re.sub(r"\(([A-Z ]+)\)", lambda m: f"({m.group(1).title()})", entry.get("agenda_item", ""))
                steps.append((entry["date"], entry["item"], f"gave the bylaw {done.group(1)} reading", title))
    place = re.search(r"\d+ [A-Z]\w+ (?:Road|Avenue|Street)", " ".join(e.get("agenda_item", "") for e in matter.get("history", [])))
    purpose = re.search(r"\bfor (an? [a-z -]+ building)\b", " ".join((e.get("notes") or {}).get("summary", "") for e in matter.get("history", [])))
    subject = (f"the rezoning of {place.group(0)}" if place else "the bylaw") + (f" for {purpose.group(1)}" if purpose else "")
    adopted = next((m.group(1) for note in matter.get("editor_notes", [])
                    for m in [re.search(r"Council adopted the bylaw on (\d{4}-\d{2}-\d{2})", note)]
                    if m and re.search(r"That Council adopt Bylaw No\. \d+\.(?: \| RESULT: |\s+)CARRIED", note)), None)
    earlier = "; ".join(f"Council {what} on {plain_date(date)}" for date, _, what, _ in steps)
    if adopted:
        status, line = "Adopted", f"Adopted: Council adopted the bylaw on {plain_date(adopted)}."
        summary = f"Council adopted {subject} on {plain_date(adopted)}." + (f" Earlier, {earlier}." if earlier else "")
    else:
        status, line = "Active", (f"Council {steps[-1][2]} on {plain_date(steps[-1][0])}." if steps else "No decision is recorded yet.")
        summary = f"A proposal for {subject}." + (f" {earlier}." if earlier else "")
    return {"id": matter["id"], "display_title": matter["title"], "summary": summary, "status_line": line, "category": "Development",
            "status": status, "timeline": [{"item": item, "headline": title} for _, item, _, title in steps]}


def unmet(instruction, text):
    """What an instruction to state an adoption still needs from the text, or "" when the text says it."""
    asked = re.search(r"Council adopted the bylaw on (\d{4}-\d{2}-\d{2})", instruction)
    if asked and not ("adopted" in text.lower() and plain_date(asked.group(1)) in text):
        return f"It does not say Council adopted the bylaw on {plain_date(asked.group(1))}."
    return ""


def check_summaries(matters):
    """The check after the writer: an adoption the text states must be in a carried motion the writer was given
    (the topic's history, or the record an editor's instruction quotes), and each instruction must be followed."""
    problems, notes = [], []
    for matter in matters:
        text = matter["text"]
        written = " ".join([text.get("summary", ""), text.get("where_it_stands", "")])
        records = matter["records"]
        motions = [f"{m.get('text')} | RESULT: {m.get('result')}" for e in records.get("history", [])
                   for m in (e.get("record") or {}).get("motions", [])] + records.get("editor_notes", [])
        if "adopted" in written.lower() and not any(re.search(r"That Council adopt .*(?:\| RESULT: |\s)CARRIED", m, re.S) for m in motions):
            problems.append({"matter": matter["id"], "statement": "adopted", "verdict": "not_in_record", "record_says": ""})
        for instruction in matter.get("editor_instructions", []):
            missing = unmet(instruction["text"], written)
            notes.append({"matter": matter["id"], "n": instruction["n"], "followed": not missing, "missing": missing})
    return {"problems": problems, "notes": notes}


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
    if fields == {"verdict", "words", "reason"}:
        # The blind check of the page's own words against one decision. Here: out of date only when the text above the
        # timeline names a step (issued, adopted, approved, a reading) with a date that is not the decision's, and then the
        # sentence that says so.
        case = json.loads(prompt)
        when = plain_date(case["decision"]["date"])
        for text in (str(v) for v in case["page"].values() if v):
            for sentence in re.split(r"(?<=[.!?])\s+| · ", text):
                # A dated statement of a step, not the page's own "Updated" line.
                if re.search(r"\b(?:issued|adopted|approved|reading)\b", sentence, re.I) and when not in sentence \
                        and re.search(r"(?:%s) \d{1,2}, \d{4}" % "|".join(MONTHS), sentence):
                    return "page words: out_of_date", {"verdict": "out_of_date", "words": sentence.strip(), "reason": "Stand-in: the page gives another date."}
        return "page words: consistent", {"verdict": "consistent", "words": "", "reason": "Stand-in: the page gives no date or stage that this decision changes."}
    if fields == {"relation", "reason"}:
        # The blind check of an entry the judge called another subject: it sees the subject and the entry's quoted
        # words only. Here: unrelated when the quote shares no distinctive word with the page's heading.
        case = json.loads(prompt)
        words = {w for w in re.findall(r"[a-z]{4,}|\d{4}", case["subject"].get("heading", "").lower())} - GENERIC
        quoted = " ".join(r.get("quote", "") for r in case["record"]).lower()
        relation = "same_subject" if any(w in quoted for w in words) else "unrelated"
        return "subject check: " + relation, {"relation": relation, "reason": "Stand-in: compared the quoted words with the page's heading."}
    if fields == {"findings"}:
        reply = judge(prompt)
        return f"judge: {len(reply['findings'])} findings", reply
    if fields == {"verdicts"} and "states" in schema["properties"]["verdicts"]["items"]["properties"]["verdict"].get("enum", []):
        # The blind citation judge at Fix: it sees the claim and the quoted passage only. A motion proves a decision
        # only with its result in the passage, and only the decision it words.
        cases = json.loads(prompt.split("\nCASES\n", 1)[-1])
        verdicts = []
        for case in cases:
            passage, claim = case.get("passage") or "", case.get("claim", "").split("Proposed change:", 1)[-1].lower()
            carried = bool(re.search(r"\bCARRIED\b", passage))
            same = any(verb in passage.lower() and done in claim for verb, done in (("adopt", "adopted"), ("third reading", "third reading"), ("approve", "approved")))
            verdicts.append({"id": case["id"], "verdict": "states" if carried and same else "does_not_state"})
        return "citation judge: " + ", ".join(v["verdict"] for v in verdicts), {"verdicts": verdicts}
    if fields == {"verdicts"}:
        # The ordinary statement check. The stand-in judges one kind of statement, a reading or the adoption of the
        # page's own bylaw, and only from a carried motion dated in the records it was given. Every other statement
        # stays unverified, and it never raises a flag: the investigation has to find what this check cannot.
        statements, records = prompt.split("\nSTATEMENTS\n", 1)[-1].split("\n\nRECORDS\n", 1)
        own = set(re.findall(r"Bylaw No\. (\d+)", " ".join(re.findall(r"^ITEM \d+ \(.*$", records, re.M))))
        decisions = []  # (step, plain date, the record's own line)
        for record in re.split(r"^(?=(?:RECORD item:|ITEM )\d+ )", records, flags=re.M):
            date = re.search(r"^(?:ITEM \d+ \((\d{4}-\d{2}-\d{2})\)|Agenda item \d+: .*, (\d{4}-\d{2}-\d{2})\)$)", record, re.M)
            for line, verb, number, reading in re.findall(
                    r"MOTION(?: motion:\d+)?: (That Council (adopt|give) Bylaw No\. (\d+)(?: (\w+) reading)?\. \| RESULT: CARRIED)", record):
                if date and number in own:
                    decisions.append(("adopted" if verb == "adopt" else f"{reading} reading", plain_date(date.group(1) or date.group(2)), line))
        extra = {k: minimal(v) for k, v in schema["properties"]["verdicts"]["items"].get("properties", {}).items()
                 if k not in {"id", "verdict", "source", "reason", "fix"}}
        verdicts = []
        for i, text in re.findall(r"^\[([^\]\n]+)\] (.*)$", statements, re.M):
            said = [step for step in ("adopted", "third reading") if step in text.lower()]
            quote = next((line for step, date, line in decisions
                          if said and step == said[0] and (date in text or not re.search(r"\d{4}", text))), None)
            if quote:
                verdicts.append({"id": i, "verdict": "supported", "source": quote, "reason": f"The record shows this step: {said[0]}.", "fix": None, **extra})
            else:
                verdicts.append({"id": i, "verdict": "cannot_check", "source": None, "reason": "Stand-in: not judged.", "fix": None, **extra})
        left = sum(v["verdict"] == "cannot_check" for v in verdicts)
        return f"statement check: {len(verdicts) - left} supported, {left} left unverified", {"verdicts": verdicts}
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
    if fields == {"actions"} and "You fix problems on a page" in prompt:
        reply = plan(prompt, schema["properties"]["actions"]["items"])
        return f"fix plan for [{plan_given(prompt)}]: " + (", ".join(a["action"] for a in reply["actions"]) or "no action"), reply
    if fields == {"matters"} and prompt.startswith("Write context for each matter"):
        reply = {"matters": [write_summary(m) for m in json.loads(prompt.split("\n\n", 1)[1])]}
        return "summary writer: " + "; ".join(m["status_line"] for m in reply["matters"])[:120], reply
    if fields == {"problems", "notes"}:
        reply = check_summaries(json.loads(prompt[prompt.rindex("\n\n[{") + 2:]))
        return f"summary check: {len(reply['problems'])} problems, {sum(not n['followed'] for n in reply['notes'])} instructions not followed", reply
    if fields == {"followed", "missing"}:
        asked, now = prompt.split("The page now reads:\n", 1)
        missing = unmet(asked, now.split("\n\nThe page's dates", 1)[0])
        return "instruction check: " + ("followed" if not missing else "not followed"), {"followed": not missing, "missing": missing}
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
