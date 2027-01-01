"""Deterministic reading of legislative decisions in Council minutes and motions.

One motion can hold several things: "consider adopting" (a proposal), "give first
reading" (a step), "adopt" (the decision) and a condition. Each becomes its own
atomic claim with its own quote, so a condition that cannot be verified never
takes the adoption down with it, and a carried motion to *consider* adoption is
never read as adoption.

The web app has the same rules in apps/web/app/services/record-decisions.server.ts.
Both are tested against shared/fixtures/legislative-decisions.json; change them together.
"""
from __future__ import annotations

import hashlib
import re

from pipeline.ingestion.matter_matching import PLANNING_FILE, bylaw_identifiers, is_city_wide

RULE_VERSION = "legislative-decisions-v4"

PASSED = {"CARRIED", "CARRIED UNANIMOUSLY", "PASSED", "ADOPTED"}
FAILED = {"DEFEATED", "NOT CARRIED"}

# An outcome is recognised by how it is printed, never by the word alone: prose such as "the motion was carried
# over" is not a recorded outcome. Four printed forms count:
#   upper case                      CARRIED. / Motion CARRIED UNANIMOUSLY
#   mixed case after "Motion"       Motion Carried Unanimously (minutes since 2023)
#   mixed case in bold              **Carried.** (minutes of 2013 to 2016, stored as Markdown)
#   mixed case alone on its line    Carried.
_ANY_CASE = r"(?:C(?:ARRIED|arried)(?:\s+U(?:NANIMOUSLY|nanimously))?|N(?:OT|ot)\s+C(?:ARRIED|arried)|D(?:EFEATED|efeated))"
OUTCOME = re.compile(rf"\*\*\s*(?:Motion\s+)?({_ANY_CASE})\.?\s*\*\*|"
                     r"(?:Motion\s+)?(CARRIED(?:\s+UNANIMOUSLY)?|NOT\s+CARRIED|DEFEATED|WITHDRAWN|TABLED)\b|"
                     r"\bMotion\s+(Carried(?:\s+Unanimously)?|Not\s+Carried|Defeated)\b|"
                     r"^[ \t]*(Carried(?:\s+Unanimously)?|Not\s+Carried|Defeated)\.?[ \t]*$", re.M)
_SECONDED = re.compile(r"(?:SE[CG]ONDED|Seconded)(?:\s+(?:BY|by))?\s*[:;]\s*(?:\*\*)?\s*"
                       r"(?:(?:(?:ACTING|Acting)\s+)?(?:COUNCILLOR|Councillor|MAYOR|Mayor)\s+)?[A-Z][A-Za-z'’.-]+")
_OPERATIVE = re.compile(r"\bTHAT\s*(?=Council\b)|\bThat\s+(?=Council\b)|\bTHAT\b")
_CLAUSE = re.compile(r";|\bAND\s+(?:FURTHER\s+)?THAT\b|(?<=[.:,])\s+(?=\d{1,2}\.\s+[A-Z])", re.I)

# Words that turn an action into something still to happen. "Consider 1st, 2nd and 3rd readings"
# and "consider adopting" are carried motions to consider, not the readings or the adoption.
_PROPOSES = re.compile(
    r"\b(?:consider\w*|recommend\w*|prepare\w*|draft\w*|schedul\w*|forward\w*|refer\w*|"
    r"intention\s+to|intends?\s+to|bring\s+forward|proceed\w*\s+with|direct\w*\s+staff)\b", re.I)
_CONDITION = re.compile(r"\b(?:subject\s+to|conditional\s+(?:up)?on|prior\s+to|once|upon|provided\s+that|"
                        r"following\s+(?:the\s+)?(?:registration|receipt|deposit|completion))\b", re.I)
_ADOPT = re.compile(r"\b(?:adopt(?:s|ed|ion|ing)?|final(?:ly)?\s+(?:reading|adopt\w*|pass\w*))\b", re.I)
_READING = re.compile(r"\b(first|second|third|1st|2nd|3rd|three)\b[^;]{0,60}?\breadings?\b|"
                      r"\breadings?\b[^;]{0,12}?\b(first|second|third)\b", re.I)
# Permits are issued or renewed by resolution: "That Development Variance Permit No. DVP22-0007 be issued".
_ISSUE = re.compile(r"\b(?:be\s+issued|issue[sd]?|issuance)\b", re.I)
_RENEW = re.compile(r"\brenew(?:s|ed|al)?\b", re.I)
# A permit's own terms ("subject to the following conditions") are not a condition on whether it was issued.
_PERMIT_CONDITION = re.compile(r"\b(?:prior\s+to\s+issuance|conditional\s+(?:up)?on|once)\b", re.I)
_RESCIND = re.compile(r"\brescind\w*\b", re.I)
_REPEAL = re.compile(r"\brepeal\w*\b", re.I)
# "adopt the report regarding Bylaw 1900" adopts a report, not the bylaw.
_NOT_THE_BYLAW = re.compile(
    r"\b(?:report|resolution|recommendation|minutes|policy|plan|strategy|agenda|pursuant|under|regarding|concerning|"
    r"with\s+respect|in\s+accordance|in\s+relation)\b", re.I)
_BYLAW_WORD = re.compile(r"\bBylaws?\b", re.I)
# "after adoption of Bylaw 2143", "within one year of adoption of Bylaw 2028", "prior to Bylaw Adoption": adoption as a
# point in time or a condition. The clause refers to a step; it does not take it.
_ADOPTION_REFERENCE = re.compile(
    r"\b(?:after|before|following|upon|until|since|pending|prior\s+to|subsequent\s+to|(?:at\s+)?the\s+time\s+of|date\s+of|as\s+of|"
    r"(?:days?|weeks?|months?|years?)\s+(?:of|from|after|following)|condition\s+of)\s+(?:the\s+)?(?:final\s+)?(?:bylaw\s+)?"
    r"(?:adoption|adopting)\b", re.I)
# Council consenting to another body's bylaw ("consent to the Capital Regional District Board adopting Bylaw No. 4719")
# is a decision to consent. The bylaw is the other body's, and Council adopts nothing.
# The noun takes the step only when Council gives it ("give final reading and adoption to Bylaw X"). Elsewhere it
# names the step: "approve the agenda with the addition of item 12.5 adoption of Bylaw No. 2276" adopts nothing.
_GIVEN = re.compile(r"\b(?:give[sn]?|giving|gave|grant(?:s|ed|ing)?|receive[sd]?)\b[^;]*$", re.I)
_CONSENT = re.compile(r"\bconsent(?:s|ed|ing)?\b", re.I)
_OTHER_BODY = re.compile(
    r"\b(?:CRD|Capital\s+Regional\s+District|Regional\s+(?:District|Board)|School\s+District|Province|Provincial|Minister)\b"
    r"[^;]{0,40}?\badopt(?:ing|s|ed|ion)?\b|"
    r"\badopt(?:ion|ed|ing)\s+(?:of\s+)?(?:by\s+)?(?:the\s+)?(?:CRD|Capital\s+Regional\s+District|Regional\s+(?:District|Board))\b|"
    r"\b(?:CRD|Capital\s+Regional\s+District|Regional\s+District)\s+Bylaws?\b", re.I)
# An amending bylaw's title names the bylaw it amends first: "Elections Bylaw No. 1819, Amendment No. 2, Bylaw
# No. 2267" is Bylaw 2267. The parent is not decided, and neither is one named after "Amendment No. 1 to".
_PARENT_BEFORE = re.compile(
    r"\bBylaws?\s+(?:No\.?\s*)?(\d+)\s*,?\s*(?:\d{4}\s*,?\s*)?\(?\s*Amendment\b(?!\s+(?:Bylaw\s+)?(?:No\.?\s*\d+\s+)?(?:to|of)\b)"
    r"(?:(?!\band\b)[^;]){0,120}?\bBylaws?\s+(?:No\.?\s*)?\d", re.I)
_PARENT_AFTER = re.compile(
    r"\bAmendment(?:\s+Bylaw)?(?:\s+No\.?\s*\d+)?\s+(?:to|of)\s+(?:the\s+)?[^;,]{0,80}?\bBylaws?\s+(?:No\.?\s*)?(\d+)", re.I)
# The stage a minutes heading prints over a motion: "(FIRST READING)", "(SECOND AND THIRD READING)", "(ADOPTION)".
# Scanned minutes join words: "(SECOND, THIRD READINGS ANDADOPTION)" prints adoption too.
_ORDINAL = r"(?:FIRST|SECOND|THIRD|1ST|2ND|3RD)"
_HEADING_STAGE = re.compile(
    rf"\b{_ORDINAL}(?:\s*(?:,|AND|&)\s*(?:AND\s+)?{_ORDINAL})*\s+READINGS?\b|(?:\b|(?<=AND))(?:FINAL\s+)?ADOPTION\b|"
    r"\((?:(?:[Ff]irst|[Ss]econd|[Tt]hird)(?:\s*(?:,|and|&)\s*(?:and\s+)?(?:[Ff]irst|[Ss]econd|[Tt]hird))*\s+[Rr]eadings?|(?:[Ff]inal\s+)?[Aa]doption)\)")
_MOVED = re.compile(r"\b(?:MOVED|Moved)(?:\s+(?:BY|by))?\s*[:;]")
_STAGE = {"first": "first", "1st": "first", "second": "second", "2nd": "second", "third": "third", "3rd": "third"}


def tidy(text: str | None) -> str:
    """One line, with the OCR join "THATCouncil" opened. Digits and punctuation are never changed."""
    return re.sub(r"\bTHAT(?=Council\b)", "THAT ", " ".join((text or "").split()))


def text_hash(text: str | None) -> str:
    """Matches Postgres md5(text): what a stored claim is compared with to see its source changed."""
    return hashlib.md5((text or "").encode("utf-8")).hexdigest()


def result_of(outcome: str | None) -> str | None:
    found = OUTCOME.search(" ".join((outcome or "").split()))
    return " ".join(next(g for g in found.groups() if g).upper().split()) if found else None


def instruments(text: str | None) -> list[str]:
    """Bylaw numbers and planning files named in a passage, in order. City-wide bylaws (Zoning Bylaw
    No. 300 and the like) say which rules apply, not which application is decided, so they never count."""
    found: list[tuple[int, str]] = []
    source = text or ""
    parents = {m.group(1) for pattern in (_PARENT_BEFORE, _PARENT_AFTER) for m in pattern.finditer(source)}
    for name in bylaw_identifiers(source):
        number = name.split(" ", 1)[1]
        # One- and two-digit numbers in a title are a series or amendment number ("Establishment Bylaw No. 1, 1990,
        # Amendment Bylaw No. 5, 2025"), or a parent bylaw; no decision is tracked under them.
        if is_city_wide(name) or number in parents or len(number.split("-")[0]) < 3:
            continue
        at = re.search(rf"\b{re.escape(number)}\b", source)
        found.append((at.start() if at else len(source), name))
    for match in PLANNING_FILE.finditer(source):
        found.append((match.start(), f"{match.group(1).upper()} {match.group(2)}-{match.group(3).upper()}"))
    seen: list[str] = []
    for _, name in sorted(found):
        if name not in seen:
            seen.append(name)
    return seen


def _stages(clause: str) -> list[str]:
    stages: list[str] = []
    for match in _READING.finditer(clause):
        words = re.findall(r"\b(first|second|third|1st|2nd|3rd|three)\b", match.group(0), re.I)
        for word in words:
            for stage in (["first", "second", "third"] if word.lower() == "three" else [_STAGE[word.lower()]]):
                if stage not in stages:
                    stages.append(stage)
    return [s for s in ("first", "second", "third") if s in stages]


def _adopts(clause: str) -> re.Match | None:
    """The first wording that adopts, ignoring adoption named only as a time or a condition."""
    references = [m.span() for m in _ADOPTION_REFERENCE.finditer(clause)]
    return next((m for m in _ADOPT.finditer(clause) if not any(a <= m.start() < b for a, b in references)), None)


def _kind(clause: str) -> tuple[str, list[str]]:
    """The action a clause takes on a bylaw, before asking whether it was only proposed."""
    bylaw = _BYLAW_WORD.search(clause)
    if _ADOPT.search(clause) and (_CONSENT.search(clause) or _OTHER_BODY.search(clause)):
        return ("consent" if _CONSENT.search(clause) else "other"), []
    if _RESCIND.search(clause):
        return "rescinded", _stages(clause)
    if _REPEAL.search(clause):
        return "repealed", []
    stages = _stages(clause)
    adopt = _adopts(clause)
    if adopt and bylaw:
        # Either "adopt <the bylaw>" with nothing else named in between, or "Bylaw No. X be adopted".
        between = clause[adopt.end():bylaw.start()] if adopt.end() <= bylaw.start() else ""
        if not _NOT_THE_BYLAW.search(between) and (adopt.start() < bylaw.start() or re.search(r"\bbe\s+(?:finally\s+)?adopted\b", clause, re.I)):
            return "adopted", stages
    if stages:
        return "reading", stages
    if _RENEW.search(clause):
        return "renewed", []
    if _ISSUE.search(clause):
        return "issued", []
    return "other", []


def clauses(text: str) -> list[tuple[int, int]]:
    """Spans of a motion's clauses in ``tidy`` text: split at ";", "AND THAT" and numbered list items."""
    spans, start = [], 0
    for match in _CLAUSE.finditer(text):
        spans.append((start, match.start()))
        start = match.end() if match.group(0).strip() else match.start()
    spans.append((start, len(text)))
    out = []
    for a, b in spans:
        while a < b and text[a] in " ;":
            a += 1
        while b > a and text[b - 1] in " ;":
            b -= 1
        if b > a:
            out.append((a, b))
    return out


def atomic_claims(text: str | None, result: str | None) -> list[dict]:
    """Every atomic claim a motion supports about a named instrument.

    Each claim carries the clause that states it. ``decided`` is true only for a carried, unconditional
    action that is not merely proposed. A clause's condition is returned as its own ``condition`` claim.
    """
    body = tidy(text)
    outcome = (result or "").strip().upper() or None
    claims: list[dict] = []
    inherited: list[str] = []
    for start, end in clauses(body):
        clause = body[start:end]
        named = instruments(clause)
        # "THAT Council: 1. Give first reading to Bylaw 1; 2. Direct staff ..." keeps each clause separate,
        # but a bare continuation ("and adopt it") cannot name an instrument by itself.
        if not named:
            continue
        inherited = named
        kind, stages = _kind(clause)
        action = (_adopts(clause) or _READING.search(clause) or _RESCIND.search(clause) or _REPEAL.search(clause)
                  or _RENEW.search(clause) or _ISSUE.search(clause))
        proposes = _PROPOSES.search(clause)
        proposed = bool(proposes and (not action or proposes.start() < action.start()))
        adopt = _adopts(clause)
        if (kind == "adopted" and not proposed and adopt and adopt.group(0).lower().endswith("adoption")
                and not _GIVEN.search(clause[:adopt.start()])):
            kind = "reading" if stages else "other"
        condition = (_PERMIT_CONDITION if kind in ("issued", "renewed") else _CONDITION).search(clause)
        conditional = bool(condition and kind != "other")
        if kind == "other" and not proposed:
            continue
        passed = outcome in PASSED
        claims.append({
            "kind": "proposed" if proposed else kind,
            "proposes": kind if proposed and kind != "other" else None,
            "stages": stages,
            "instruments": named,
            "result": outcome,
            "decided": passed and not proposed and not conditional and kind != "other",
            "defeated": outcome in FAILED,
            "conditional": conditional,
            "conflict": None,
            "quote": clause[:condition.start()].rstrip(" ,") if conditional else clause,
            "start": start,
            "end": start + condition.start() if conditional else end,
        })
        if conditional:
            claims.append({
                "kind": "condition", "proposes": None, "stages": [], "instruments": inherited, "result": outcome,
                "decided": False, "defeated": False, "conditional": False, "conflict": None,
                "quote": clause[condition.start():], "start": start + condition.start(), "end": end,
            })
    return claims


def decision_blocks(text: str | None) -> list[dict]:
    """Formal motions in a minutes passage: the operative words and the printed outcome.

    Works on layout text and on text flattened to one line. A block starts after the seconder line
    (or at the last "THAT" when the passage has none) and ends at its own outcome. An outcome with
    nothing operative before it is returned with ``body`` None so a census can count it as unread.
    """
    source = text or ""
    blocks, floor = [], 0
    for outcome in OUTCOME.finditer(source):
        segment = source[floor:outcome.start()]
        start = None
        seconders = list(_SECONDED.finditer(segment))
        if seconders:
            start = seconders[-1].end()
        else:
            operative = list(_OPERATIVE.finditer(segment))
            if operative:
                start = operative[0].start()
        body = segment[start:].strip() if start is not None else None
        if body:
            offset = floor + start + (len(segment[start:]) - len(segment[start:].lstrip()))
            moved = list(_MOVED.finditer(segment[:start]))
            blocks.append({"body": body, "result": result_of(outcome.group(0)), "start": offset,
                           "end": outcome.end(), "outcome_quote": outcome.group(0),
                           "heading": heading_stage(segment[:moved[-1].start() if moved else start])})
        else:
            blocks.append({"body": None, "result": result_of(outcome.group(0)), "start": outcome.start(),
                           "end": outcome.end(), "outcome_quote": outcome.group(0), "heading": None})
        floor = outcome.end()
    return blocks


def heading_stage(heading: str) -> dict | None:
    """The stages printed in the heading over a motion, or None when it prints none."""
    labels = [" ".join(m.group(0).strip("()").split()).upper() for m in _HEADING_STAGE.finditer(heading)]
    if not labels:
        return None
    label = " / ".join(dict.fromkeys(labels))
    stages = _stages(" ".join(text.lower() for text in labels if "READING" in text))
    return {"label": label, "adoption": "ADOPTION" in label, "stages": stages,
            "bylaws": [name for name in instruments(heading) if name.startswith("Bylaw ")]}


def block_claims(block: dict) -> list[dict]:
    """A block's atomic claims, checked against the heading the minutes print over it.

    A heading that says FIRST READING over a carried motion to adopt is a conflict in the record. Neither line is
    taken as proof: the claim keeps both, is not ``decided``, and goes to a person."""
    return _against_heading(atomic_claims(block["body"], block["result"]), block.get("heading"))


def motion_claims(text: str | None, result: str | None, title: str | None) -> list[dict]:
    """A motion row's atomic claims, checked against the stage its agenda item's title prints.

    The row holds only the motion's words, so a title ending "(FIRST READING)" over "That Council adopt Bylaw
    No. 1596" is the same contradiction as in the minutes, and is marked the same way."""
    return _against_heading(atomic_claims(text, result), heading_stage(title or ""))


def _against_heading(claims: list[dict], heading: dict | None) -> list[dict]:
    if not heading:
        return claims
    for claim in claims:
        # A heading that names only other bylaws is not this motion's heading: the text between them was lost, or
        # the minutes misprint a number. It says nothing about the stage of the bylaw the motion names.
        if heading["bylaws"] and not set(heading["bylaws"]) & set(claim["instruments"]):
            continue
        disagrees = (claim["kind"] == "adopted" and not heading["adoption"]) or (
            claim["kind"] == "reading" and (not heading["stages"] if heading["adoption"] else not set(claim["stages"]) & set(heading["stages"])))
        if disagrees:
            claim["conflict"] = f'the heading over this motion says {heading["label"]}'
            claim["decided"] = False
    return claims


_MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october",
           "november", "december"]
_DAY_OF = re.compile(r"^\s*(?:(?:this|on|the)\s+)*(\d{1,2})\s*\S{0,3}\s*day\s+of\s+([A-Za-z]+)[,.]?\s*(\d{4})", re.I)


def _date_after(text: str, at: int) -> str | None:
    found = _DAY_OF.match(text[at:at + 90])
    if not found:
        return None
    month = next((i for i, name in enumerate(_MONTHS) if name.startswith(found.group(2).lower()[:3])), None)
    day = int(found.group(1))
    if month is None or not 1 <= day <= 31:
        return None
    return f"{int(found.group(3)):04d}-{month + 1:02d}-{day:02d}"


def signed_claims(full_text: str | None) -> list[dict]:
    """The reading and adoption lines printed on a bylaw copy, each with its own words and ISO date.

    A copy with no legible adoption line establishes nothing about adoption; it may be a draft."""
    text = " ".join((full_text or "").split())
    out: list[dict] = []
    for match in re.finditer(r"READ\s+A\s+((?:FIRST|SECOND|THIRD)(?:\s*,?\s*(?:AND\s+)?(?:SECOND|THIRD))*)\s+TIMES?\b", text, re.I):
        day = _date_after(text, match.end())
        if day:
            stages = [s for s in ("first", "second", "third") if s in match.group(1).lower()]
            out.append({"kind": "signed_reading", "stages": stages, "date": day,
                        "quote": text[match.start():match.end() + _DAY_OF.match(text[match.end():match.end() + 90]).end()]})
    for match in re.finditer(r"\b(?:RECONSIDERED,?\s+(?:FINALLY\s+PASSED\s+)?AND\s+)?(?:FINALLY\s+)?ADOPTED\b", text, re.I):
        day = _date_after(text, match.end())
        if day:
            out.append({"kind": "signed_adoption", "stages": [], "date": day,
                        "quote": text[match.start():match.end() + _DAY_OF.match(text[match.end():match.end() + 90]).end()]})
            break
    return out


def signed_dates(full_text: str | None) -> dict[str, str]:
    """Reading and adoption dates printed on a bylaw copy, as ISO dates (the web app's parseBylawDates)."""
    out: dict[str, str] = {}
    for claim in signed_claims(full_text):
        if claim["kind"] == "signed_adoption":
            out.setdefault("adopted", claim["date"])
        for stage in claim["stages"]:
            out.setdefault(stage, claim["date"])
    return out
