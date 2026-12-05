"""Short headlines for a meeting's summary points, for the home page.

A held meeting's highlights (``meetings.meta.highlights.bullets``) and a planned
meeting's agenda summary (``meetings.summary``) are full sentences, written to sit
under the meeting's name. The home page leads with them in large type, where a
sentence reads long, so each point also gets a newspaper-style headline in
``meetings.meta.headlines``::

    {"version": "1", "points": [{"text": "<the point, as stored>", "headline": "..."}]}

A headline is keyed by its point's exact text: when the points are rewritten the
old headlines simply stop matching (the page falls back to the sentence) and the
meeting counts as stale. Only the ``headlines`` key of ``meta`` is replaced, with
a compare-and-swap on ``updated_at``. Bump ``HEADLINES_VERSION`` after a prompt
change and run ``main.py --stage meeting-headlines --stale``.
"""
from __future__ import annotations

import json
import re
from typing import Any

from pydantic import BaseModel
from supabase import Client

from pipeline import ai
from pipeline.ai import glossary

HEADLINES_VERSION = "1"
MAX_POINTS = 4
_BULLET = re.compile(r"^[-*•]\s+")

SYSTEM = """You write headlines for the points of a council meeting summary in a small Canadian city, for residents skimming a front page.
Each point is one sentence. When `planned` is false it says what Council did at the meeting. When `planned` is true the meeting
has not happened: the point says what is proposed on its agenda, and nothing has been decided.
Each headline is 3 to 8 words, sentence case, no trailing period.
Lead with what changes for residents (the thing, place or amount), not with a verb like "Adopted", "Approved" or "Moved".
Say what it means in practice, in everyday words ("garbage", not "solid waste"; "developers", not "development charges").
Prefer concrete nouns: the street, the facility, the dollar amount, who is affected.
Write like a newspaper: "Garbage pickup capped at $280", "Developers to pay toward new parks", "Clinic cleared for Happy Valley Road".
Keep the stage the point gives, in its words: a point that says "one step from final approval" gets a headline that says so
("Walfred Road rezoning one step from final approval"); never turn a step into a final decision.
Use that phrase whole or not at all: never bend it ("one step from ending", "one step from approval"). When it makes the headline
long or awkward, say "set to" or "close to" instead: "Fixed 7 p.m. council start set to end", "Walfred Road townhouses close to approval".
For a planned meeting, say it is proposed, sought or up for a vote, never that it happened:
"$77,230 sought for emergency supplies", "Fixed 7 pm meeting start could end", "Regional board seats to be filled".
When a point covers several things, headline the most significant one.
Write it the way a person would say it, with no stacked nouns: "Election procedures to be reviewed", not
"Election procedures review and report requested"; "Walfred Road townhouses move toward a vote", not "Walfred Road rezoning vote consideration approved".
No bylaw or permit numbers, policy codes, quotation marks, "Council" as the subject, or the city name.
A point can be vaguer than the news in it. `meeting_notes`, when given, is the fuller summary of the same meeting: use it to find
what the point means for residents and lead with that. A point that says meeting start times change, with notes that say the
starts are earlier, is "Earlier council meeting starts one step from final approval", not "Fixed meeting start time one step from ending".
Prefer the direction the notes give (earlier, later, higher, lower, more, fewer) over a vague word such as "changes", "updated",
"flexible" or "new rules".
Headline only what the point is about: never bring in a different item from the notes.
The point and the notes are your only sources: never add a detail, number, place or outcome that is in neither."""

SYSTEM = SYSTEM + "\n\n" + glossary.prompt_block("resident", only=glossary.ids(["bylaws", "land"], plus=["carried", "defeated", "tabled", "referred", "closed-meeting"]))


class PointHeadline(BaseModel):
    index: int
    headline: str


class PointHeadlines(BaseModel):
    points: list[PointHeadline]


def meeting_points(meeting: dict) -> list[str]:
    """The points the home page shows for a meeting: its highlights, or a planned meeting's agenda summary bullets."""
    bullets = ((meeting.get("meta") or {}).get("highlights") or {}).get("bullets")
    if isinstance(bullets, list):
        points = [b.strip() for b in bullets if isinstance(b, str) and b.strip()]
        if points:
            return points[:MAX_POINTS]
    if (meeting.get("status") or "") == "Planned" and meeting.get("has_agenda"):
        lines = [line.strip() for line in (meeting.get("summary") or "").splitlines() if line.strip()]
        if lines and all(_BULLET.match(line) for line in lines):
            return [_BULLET.sub("", line).strip() for line in lines][:MAX_POINTS]
    return []


def stored_texts(meeting: dict) -> list[str]:
    stored = (meeting.get("meta") or {}).get("headlines") or {}
    return [p.get("text") for p in stored.get("points") or [] if isinstance(p, dict)]


def needs_headlines(meeting: dict) -> bool:
    """True when the meeting has points and its stored headlines are missing, for other points, or from an older prompt."""
    points = meeting_points(meeting)
    if not points:
        return False
    stored = (meeting.get("meta") or {}).get("headlines") or {}
    return str(stored.get("version") or "") != HEADLINES_VERSION or stored_texts(meeting) != points


def _prompt(points: list[str], planned: bool, notes: str = "") -> str:
    items = [{"index": i, "point": text} for i, text in enumerate(points)]
    inputs: dict[str, Any] = {"planned": planned, "points": items}
    if notes:
        inputs["meeting_notes"] = notes
    return (
        "Write a headline for each point below: one entry in `points` per point, same index.\n\n"
        + json.dumps(inputs, ensure_ascii=False)
    )


def _clean(headline: Any) -> str:
    return str(headline or "").strip().strip('"“”').strip().rstrip(".").strip()


def generate(meeting: dict) -> dict | None:
    """Model output for one meeting (nothing written). None when the meeting has no points to headline."""
    points = meeting_points(meeting)
    if not points:
        return None
    planned = (meeting.get("status") or "") == "Planned"
    # A held meeting's points are its highlights; its summary is the fuller account they were written from.
    notes = "" if planned else (meeting.get("summary") or "").strip()
    result = ai.json(_prompt(points, planned, notes), stage="writing", schema=PointHeadlines, system=SYSTEM)
    by_index = {p.index: _clean(p.headline) for p in result.points}
    out = [{"text": text, "headline": by_index[i]} for i, text in enumerate(points) if by_index.get(i)]
    return {"version": HEADLINES_VERSION, "points": out} if out else None


def write_headlines(supabase: Client, meeting_id: int, headlines: dict | None, *, attempts: int = 4) -> bool:
    """Replace only ``meta.headlines`` (None removes it), guarded by ``updated_at`` so concurrent meta writers are never lost."""
    for _ in range(attempts):
        rows = supabase.table("meetings").select("meta, updated_at").eq("id", meeting_id).execute().data or []
        if not rows:
            return False
        meta = dict(rows[0].get("meta") or {})
        if headlines is None:
            if "headlines" not in meta:
                return True
            meta.pop("headlines")
        else:
            meta["headlines"] = headlines
        query = supabase.table("meetings").update({"meta": meta}).eq("id", meeting_id)
        if rows[0].get("updated_at"):
            query = query.eq("updated_at", rows[0]["updated_at"])
        if query.execute().data:
            return True
    return False


def headline_meeting(supabase: Client, meeting_id: int, *, dry_run: bool = False) -> dict | None:
    """Generate and store headlines for one meeting's points. Returns what was generated."""
    rows = (
        supabase.table("meetings")
        .select("id, status, has_agenda, summary, meta")
        .eq("id", meeting_id)
        .execute()
        .data
    ) or []
    if not rows:
        return None
    headlines = generate(rows[0])
    if not dry_run:  # no points clears an older entry
        if not write_headlines(supabase, meeting_id, headlines):
            raise RuntimeError("meta changed underneath on every attempt; not written")
    return headlines
