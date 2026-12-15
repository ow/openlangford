"""Read-only completion check after a targeted Council minutes intake."""
from __future__ import annotations

import argparse
import json
import shutil
from pathlib import Path
from urllib.parse import urlparse

from pipeline.ingestion.late_attendance import verified
from pipeline.ingestion.roster_attendance import roster_attendance
from pipeline.postgrest import paginate


def completion_problems(meeting_id, day, expected, saved, motions, votes, expected_motions, expected_votes):
    """Compare persisted rows with the source roster and independently counted motion/vote totals."""
    problems = [f"Roster unresolved: {r.get('name') or r['person_id']} ({r['reason']})"
                for r in expected["unresolved"]]
    source_rows = expected["records"]
    if not source_rows:
        problems.append("No verified roster entries were established from the supplied minutes.")
    by_person = {r["person_id"]: r for r in saved}
    for row in source_rows:
        person_id = row["person_id"]
        actual = by_person.get(person_id, {})
        if not verified(actual, meeting_id, day):
            problems.append(f"Missing verified attendance for person {person_id}.")
        elif json.loads(actual["notes"])["state"] != json.loads(row["notes"])["state"]:
            problems.append(f"Attendance conflicts with the source for person {person_id}; review rather than overwrite.")
    if len(motions) != expected_motions:
        problems.append(f"Motion rows: expected {expected_motions}, found {len(motions)}.")
    if len(votes) != expected_votes:
        problems.append(f"Named vote rows: expected {expected_votes}, found {len(votes)}.")
    return problems


def check(supabase, args):
    rows = supabase.table("meetings").select("id,municipality_id,organization_id,meeting_date,status").eq(
        "id", args.meeting_id).limit(2).execute().data
    if len(rows) != 1:
        raise ValueError("Identify exactly one meeting.")
    m = rows[0]
    city = supabase.table("municipalities").select("id").eq("slug", "langford").eq(
        "id", m["municipality_id"]).execute().data
    council = supabase.table("organizations").select("id").eq("id", m["organization_id"]).eq(
        "municipality_id", m["municipality_id"]).eq("classification", "Council").execute().data
    if len(city) != 1 or len(council) != 1 or str(m["status"]).lower() in ("canceled", "cancelled"):
        raise ValueError("This check requires a noncancelled Langford Council meeting.")
    day = m["meeting_date"]
    memberships = paginate(lambda: supabase.table("memberships").select(
        "person_id,start_date,end_date,people(name)").eq("organization_id", m["organization_id"]).order("id"))
    members = {}
    for row in memberships:
        if (not row["start_date"] or row["start_date"] <= day) and (not row["end_date"] or day <= row["end_date"]):
            members[row["person_id"]] = {"person_id": row["person_id"], "name": (row.get("people") or {}).get("name")}
    if not members:
        raise ValueError("No active Council membership roster found.")
    text = None
    if not shutil.which("pdftotext"):
        # Studio fallback: still page one of the supplied PDF, never AI-extracted text.
        import fitz
        with fitz.open(args.minutes_pdf) as pdf:
            text = pdf[0].get_text(sort=True)
    expected = roster_attendance(list(members.values()), args.meeting_id, day, args.minutes_pdf, args.source_url, text=text)
    saved = paginate(lambda: supabase.table("attendance").select("meeting_id,person_id,notes").eq(
        "meeting_id", args.meeting_id).order("id"))
    motions = paginate(lambda: supabase.table("motions").select("id").eq(
        "meeting_id", args.meeting_id).order("id"))
    votes = []
    for start in range(0, len(motions), 75):
        ids = [row["id"] for row in motions[start:start + 75]]
        votes.extend(paginate(lambda: supabase.table("votes").select("id").in_("motion_id", ids).order("id")))
    return completion_problems(args.meeting_id, day, expected, saved, motions, votes,
                               args.expected_motions, args.expected_named_votes)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--meeting-id", type=int, required=True)
    parser.add_argument("--minutes-pdf", type=Path, required=True)
    parser.add_argument("--source-url", required=True)
    parser.add_argument("--expected-motions", type=int, required=True, help="Count in the source, including proposed motions without a vote.")
    parser.add_argument("--expected-named-votes", type=int, required=True, help="Individually recorded votes, without inferring other ballots.")
    args = parser.parse_args()
    source = urlparse(args.source_url)
    if (args.meeting_id <= 0 or args.expected_motions < 0 or args.expected_named_votes < 0 or
            source.scheme != "https" or source.netloc not in ("pub-langford.escribemeetings.com", "langford.ca", "www.langford.ca")):
        parser.error("Use a valid meeting ID, nonnegative counts, and a public City of Langford source URL.")
    from supabase import create_client
    from pipeline import config
    client = create_client(config.SUPABASE_URL, config.SUPABASE_SECRET_KEY or config.SUPABASE_KEY)
    for text in (problems := check(client, args)):
        print(text)
    if not problems:
        print("Source roster, motion count, and named-vote count match stored records.")
    return int(bool(problems))


if __name__ == "__main__":
    raise SystemExit(main())
