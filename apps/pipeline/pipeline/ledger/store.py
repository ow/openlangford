"""Keep the derived ledger in Postgres: plan first, write only when told to twice.

Every command prints a plan. Rows change only with ``--apply`` and RECORD_LEDGER_WRITES=1 in the
environment, and a rebuild must name its meetings: there is no blanket backfill. Derived rows are
replaced in place for the scope given; links an editor accepted are never touched by a rebuild.
"""
from __future__ import annotations

import hashlib
import json
import os
from datetime import datetime, timezone

from pipeline.ingestion.matter_matching import identifying, matter_identifiers, parse_compound_identifier
from pipeline.ledger.census import run_census, visible
from pipeline.ledger.corpus import load_streets
from pipeline.ledger.rules import FAILED, PASSED, RULE_VERSION, block_claims, decision_blocks, motion_claims, signed_claims, text_hash

WRITE_FLAG = "RECORD_LEDGER_WRITES"


def writes_enabled() -> bool:
    return os.environ.get(WRITE_FLAG) == "1"


def _key(*parts) -> str:
    return hashlib.sha256(json.dumps(parts, sort_keys=True, default=str, ensure_ascii=False).encode()).hexdigest()


def _date_kind(claim: dict) -> str | None:
    if claim["result"] in FAILED:
        return "defeated"
    if claim["result"] not in PASSED:
        return None  # withdrawn, tabled or no printed outcome: nothing was decided either way
    return "proposed" if claim["kind"] == "proposed" else "carried"


def desired_claims(corpus: dict, *, bylaws: bool = False) -> list[dict]:
    """The record_claims rows the corpus supports, each with its instruments."""
    city = corpus["municipality_id"]
    dates = {m["id"]: str(m["meeting_date"])[:10] for m in corpus.get("meetings", []) if m.get("meeting_date")}
    rows: list[dict] = []

    def add(claim, *, meeting_id, motion_id=None, section_id=None, offset=None, source_hash):
        kind = _date_kind(claim)
        if not kind or meeting_id not in dates:
            return
        rows.append({
            "municipality_id": city, "meeting_id": meeting_id, "motion_id": motion_id, "document_section_id": section_id,
            "bylaw_id": None, "kind": claim["kind"], "proposes": claim["proposes"], "stages": claim["stages"],
            "result": claim["result"], "decided": claim["decided"], "conditional": claim["conditional"],
            "conflict": claim.get("conflict"), "event_date": dates[meeting_id], "date_kind": kind, "quote": claim["quote"], "source_offset": offset,
            "source_hash": source_hash, "rule_version": RULE_VERSION, "instruments": claim["instruments"],
            # The key covers everything the row is derived from, so a rebuild replaces a claim whose text, item
            # title or meeting date changed even when the bylaw and the step are the same.
            "claim_key": _key(RULE_VERSION, "motion" if motion_id else "section", motion_id or section_id, offset,
                              claim["start"], claim["kind"], claim["instruments"], claim["stages"], source_hash, dates[meeting_id]),
        })

    titles = {item["id"]: item.get("title") for item in corpus.get("agenda_items", [])}
    for motion in corpus.get("motions", []):
        # A motion row is read under its agenda item's title (the stage it prints), so the title is part of its source.
        title = titles.get(motion.get("agenda_item_id"))
        digest = text_hash((motion.get("text_content") or "") + "|" + (motion.get("result") or "") + "|" + (title or ""))
        for claim in motion_claims(motion.get("text_content"), motion.get("result"), title):
            add(claim, meeting_id=motion["meeting_id"], motion_id=motion["id"], source_hash=digest)
    for section in corpus.get("sections", []):
        digest = text_hash(section.get("section_text") or "")
        for block in decision_blocks(section.get("section_text")):
            # Read under the heading the minutes print over the motion; a contradicted step is stored as a conflict.
            for claim in block_claims(block) if block["body"] else []:
                add(claim, meeting_id=section["meeting_id"], section_id=section["id"], offset=block["start"], source_hash=digest)
    for bylaw in corpus.get("bylaws", []) if bylaws else []:
        number = str(bylaw.get("bylaw_number") or "").strip()
        if not number:
            continue
        # The copy's number says which bylaw its dates belong to, so it is part of the source.
        digest = text_hash(str(bylaw.get("bylaw_number") or "") + "|" + (bylaw.get("full_text") or ""))
        for index, line in enumerate(signed_claims(bylaw.get("full_text"))):
            rows.append({
                "municipality_id": city, "meeting_id": None, "motion_id": None, "document_section_id": None,
                "bylaw_id": bylaw["id"], "kind": line["kind"], "proposes": None, "stages": line["stages"], "result": None,
                "decided": line["kind"] == "signed_adoption", "conditional": False, "conflict": None, "event_date": line["date"],
                "date_kind": "signed", "quote": line["quote"], "source_offset": None,
                "source_hash": digest, "rule_version": RULE_VERSION,
                "instruments": [f"Bylaw {number}"],
                "claim_key": _key(RULE_VERSION, "bylaw", bylaw["id"], index, line["kind"], line["stages"], digest, line["date"]),
            })
    return rows


def desired_matter_instruments(corpus: dict) -> list[tuple[int, str, str, str]]:
    """(matter, instrument, basis, hash of the identifier and title it was read from) for every visible matter."""
    rows = []
    for matter in corpus.get("matters", []):
        if not visible(matter):
            continue
        from_identifier = identifying(parse_compound_identifier(matter.get("identifier")))
        for name in sorted(matter_identifiers(matter)):
            rows.append((matter["id"], name, "identifier" if name in from_identifier else "title",
                         text_hash((matter.get("identifier") or "") + "|" + (matter.get("title") or ""))))
    return rows


_COLUMNS = ("municipality_id", "claim_key", "meeting_id", "motion_id", "document_section_id", "bylaw_id", "kind", "proposes",
            "stages", "result", "decided", "conditional", "conflict", "event_date", "date_kind", "quote", "source_offset",
            "source_hash", "rule_version")


def plan_rebuild(cursor, corpus: dict, *, meeting_ids: list[int], bylaws: bool) -> dict:
    """Compare what the rules derive for this scope with what is stored. Reads only."""
    wanted = {row["claim_key"]: row for row in desired_claims(corpus, bylaws=bylaws)
              if (row["meeting_id"] in meeting_ids) or (bylaws and row["bylaw_id"])}
    cursor.execute("SELECT claim_key FROM record_claims WHERE municipality_id = %s AND (meeting_id = ANY(%s) OR (%s AND bylaw_id IS NOT NULL))",
                   (corpus["municipality_id"], list(meeting_ids), bylaws))
    stored = {row[0] for row in cursor.fetchall()}
    links = set(desired_matter_instruments(corpus))
    cursor.execute("SELECT mi.matter_id, mi.instrument, mi.basis, mi.source_hash FROM matter_instruments mi JOIN matters m ON m.id = mi.matter_id "
                   "WHERE m.municipality_id = %s AND mi.basis <> 'editor'", (corpus["municipality_id"],))
    stored_links = {tuple(row) for row in cursor.fetchall()}
    cursor.execute("SELECT mi.matter_id, mi.instrument FROM matter_instruments mi JOIN matters m ON m.id = mi.matter_id "
                   "WHERE m.municipality_id = %s AND mi.basis = 'editor'", (corpus["municipality_id"],))
    editor = {tuple(row) for row in cursor.fetchall()}
    links = {link for link in links if link[:2] not in editor}
    return {"insert": [wanted[k] for k in sorted(wanted.keys() - stored)], "delete": sorted(stored - wanted.keys()),
            "unchanged": len(wanted.keys() & stored), "link_insert": sorted(links - stored_links),
            "link_delete": sorted(stored_links - links), "scope": {"meeting_ids": sorted(meeting_ids), "bylaws": bylaws}}


def apply_rebuild(cursor, plan: dict) -> None:
    if plan["delete"]:
        cursor.execute("DELETE FROM record_claims WHERE claim_key = ANY(%s)", (plan["delete"],))
    for row in plan["insert"]:
        cursor.execute(f"INSERT INTO record_claims ({', '.join(_COLUMNS)}) VALUES ({', '.join(['%s'] * len(_COLUMNS))}) RETURNING id",
                       [row[c] for c in _COLUMNS])
        claim_id = cursor.fetchone()[0]
        for name in row["instruments"]:
            cursor.execute("INSERT INTO record_claim_instruments (claim_id, instrument) VALUES (%s, %s)", (claim_id, name))
    for matter_id, name, basis, _digest in plan["link_delete"]:
        cursor.execute("DELETE FROM matter_instruments WHERE matter_id = %s AND instrument = %s AND basis = %s", (matter_id, name, basis))
    for matter_id, name, basis, digest in plan["link_insert"]:
        cursor.execute("INSERT INTO matter_instruments (matter_id, instrument, basis, source_hash) VALUES (%s, %s, %s, %s) "
                       "ON CONFLICT (matter_id, instrument) DO NOTHING", (matter_id, name, basis, digest))


def desired_candidates(corpus: dict, streets: list[str], *, today: str | None = None) -> list[dict]:
    """Leads from the census, as rows for record_link_candidates. Nothing here is a decision."""
    report = run_census(corpus, streets, today=today)
    city = corpus["municipality_id"]
    rows = []
    for pair in report["properties"]["suffix_pairs"]:
        proposal = pair["proposed_alias"]
        for alias in proposal["alias_property_ids"] if proposal else []:
            rows.append({"municipality_id": city, "kind": "property_alias", "property_id": alias,
                         "alias_of_property_id": proposal["of_property_id"], "matter_id": None, "instrument": None,
                         "basis": "street_list_single_official_type",
                         "evidence": {"official_types": pair["official_types"], "rows": pair["rows"],
                                      "same_coordinates": pair["same_coordinates"],
                                      "note": "The City's street list has one type for this street name. The same coordinates are support, not proof."},
                         "candidate_key": _key("property_alias", alias, proposal["of_property_id"])})
    for lead in report["continuation_candidates"]["proposed"]:
        rows.append({"municipality_id": city, "kind": "matter_instrument", "property_id": None, "alias_of_property_id": None,
                     "matter_id": lead["matter_id"], "instrument": lead["instrument"],
                     "basis": "only_instrument_decided_at_site_within_window:" + lead["site_match"],
                     "evidence": {k: lead[k] for k in ("first_seen", "last_seen", "first_decision", "instrument_matter_id",
                                                       "site_match", "same_site_matters")},
                     "candidate_key": _key("matter_instrument", lead["matter_id"], lead["instrument"])})
    return rows


def apply_candidates(cursor, rows: list[dict], municipality_id: int) -> dict:
    """Bring the undecided part of the queue in line with what the census proposes now.

    ``rows`` must come from the whole municipality. A new lead is added. A pending lead the census no longer proposes
    (the record was corrected, or the rules changed) is withdrawn, so nobody reviews a stale one, and it returns to
    pending if it is proposed again. A pending lead's evidence is refreshed. An accepted or rejected candidate is an
    editor's decision and is never changed here."""
    counts = {"added": 0, "withdrawn": 0, "restored": 0, "refreshed": 0}
    cursor.execute("SELECT candidate_key, id, status, basis, evidence FROM record_link_candidates WHERE municipality_id = %s FOR UPDATE",
                   (municipality_id,))
    stored = {row[0]: row[1:] for row in cursor.fetchall()}
    wanted = {row["candidate_key"]: row for row in rows}
    for key, row in wanted.items():
        evidence = json.dumps(row["evidence"], default=str)
        if key not in stored:
            cursor.execute(
                "INSERT INTO record_link_candidates (municipality_id, candidate_key, kind, property_id, alias_of_property_id, matter_id, "
                "instrument, basis, evidence) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s) ON CONFLICT (candidate_key) DO NOTHING",
                (row["municipality_id"], key, row["kind"], row["property_id"], row["alias_of_property_id"],
                 row["matter_id"], row["instrument"], row["basis"], evidence))
            counts["added"] += cursor.rowcount
            continue
        candidate_id, status, basis, old = stored[key]
        if status not in ("pending", "withdrawn") or (status == "pending" and basis == row["basis"] and old == json.loads(evidence)):
            continue
        cursor.execute("UPDATE record_link_candidates SET basis = %s, evidence = %s WHERE id = %s", (row["basis"], evidence, candidate_id))
        if status == "withdrawn":
            _journal(cursor, candidate_id, "pending", "census", {"reason": "proposed again by the census", "changed": []})
            counts["restored"] += 1
        else:
            counts["refreshed"] += 1
    for key, (candidate_id, status, _basis, _evidence) in stored.items():
        if key not in wanted and status == "pending":
            _journal(cursor, candidate_id, "withdrawn", "census", {"reason": "no longer proposed by the census", "changed": []})
            counts["withdrawn"] += 1
    return counts


def _journal(cursor, candidate_id: int, status: str, by: str, effect: dict) -> None:
    entry = {"at": datetime.now(timezone.utc).isoformat(), "by": by, "status": status, **effect}
    cursor.execute("UPDATE record_link_candidates SET status = %s, decided_by = %s, decided_at = now(), "
                   "journal = journal || %s::jsonb WHERE id = %s", (status, by, json.dumps([entry]), candidate_id))


def decide_candidate(cursor, candidate_id: int, *, accept: bool, by: str) -> dict:
    """Accept or reject a pending candidate. Accepting a matter link adds one editor row to matter_instruments;
    accepting an alias only records that the two rows are one site. Neither merges matters or moves links."""
    cursor.execute("SELECT kind, status, matter_id, instrument FROM record_link_candidates WHERE id = %s FOR UPDATE", (candidate_id,))
    found = cursor.fetchone()
    if not found:
        raise ValueError("No such candidate")
    kind, status, matter_id, instrument = found
    if status != "pending":
        raise ValueError(f"Candidate is {status}; revert it first")
    effect: dict = {"changed": []}
    if accept and kind == "matter_instrument":
        cursor.execute("INSERT INTO matter_instruments (matter_id, instrument, basis, candidate_id) VALUES (%s, %s, 'editor', %s) "
                       "ON CONFLICT (matter_id, instrument) DO NOTHING", (matter_id, instrument, candidate_id))
        if cursor.rowcount:
            effect["changed"].append({"table": "matter_instruments", "inserted": [matter_id, instrument]})
    _journal(cursor, candidate_id, "accepted" if accept else "rejected", by, effect)
    return effect


def revert_candidate(cursor, candidate_id: int, *, by: str) -> dict:
    """Undo a decision exactly: remove the row acceptance added and return the candidate to pending."""
    cursor.execute("SELECT status FROM record_link_candidates WHERE id = %s FOR UPDATE", (candidate_id,))
    found = cursor.fetchone()
    if not found or found[0] not in ("accepted", "rejected"):
        raise ValueError("Only a decided candidate can be reverted")
    cursor.execute("DELETE FROM matter_instruments WHERE candidate_id = %s RETURNING matter_id, instrument", (candidate_id,))
    removed = [list(row) for row in cursor.fetchall()]
    effect = {"changed": [{"table": "matter_instruments", "deleted": removed}] if removed else []}
    _journal(cursor, candidate_id, "reverted", by, effect)
    cursor.execute("UPDATE record_link_candidates SET status = 'pending' WHERE id = %s", (candidate_id,))
    return effect


def _may_write(args) -> bool:
    if not args.apply:
        print("Plan only. Nothing was written (add --apply and set RECORD_LEDGER_WRITES=1 to write).")
        return False
    if not writes_enabled():
        raise SystemExit(f"--apply needs {WRITE_FLAG}=1 in the environment; nothing was written")
    return True


def add_commands(commands, source, load_corpus, write_report) -> None:
    from pipeline.db import connect, run_write

    def rebuild(args) -> int:
        if not args.meeting and not args.bylaws:
            raise SystemExit("Name the scope: --meeting ID [ID ...] and/or --bylaws. There is no rebuild of everything.")
        corpus = load_corpus(args)
        connection = connect()
        try:
            with connection.cursor() as cursor:
                cursor.execute("SET TRANSACTION READ ONLY")
                plan = plan_rebuild(cursor, corpus, meeting_ids=args.meeting or [], bylaws=args.bylaws)
            connection.rollback()
            print(json.dumps({"insert": len(plan["insert"]), "delete": len(plan["delete"]), "unchanged": plan["unchanged"],
                              "link_insert": len(plan["link_insert"]), "link_delete": len(plan["link_delete"]), "scope": plan["scope"]}))
            write_report(args.output, plan)
            if _may_write(args):
                run_write(lambda cursor: apply_rebuild(cursor, plan), connection)
                print("Applied.")
        finally:
            connection.close()
        return 0

    def candidates(args) -> int:
        rows = desired_candidates(load_corpus(args), load_streets(), today=args.today)
        print(json.dumps({"property_alias": sum(r["kind"] == "property_alias" for r in rows),
                          "matter_instrument": sum(r["kind"] == "matter_instrument" for r in rows)}))
        write_report(args.output, {"candidates": rows})
        if _may_write(args):
            if args.fixture or args.inventory:
                raise SystemExit("Candidates are written only from the database: a partial corpus would withdraw leads it cannot see.")
            print(json.dumps(run_write(lambda cursor: apply_candidates(cursor, rows, args.municipality_id))) + " Decided candidates were left alone.")
        return 0

    def decide(args) -> int:
        if not _may_write(args):
            return 0
        work = ((lambda cursor: revert_candidate(cursor, args.id, by=args.by)) if args.command == "revert"
                else (lambda cursor: decide_candidate(cursor, args.id, accept=args.accept, by=args.by)))
        print(json.dumps(run_write(work), default=str))
        return 0

    sub = commands.add_parser("rebuild", help="Derive record_claims and matter_instruments for named meetings")
    source(sub)
    sub.add_argument("--meeting", type=int, nargs="+", help="Meeting ids whose motions and minutes to derive")
    sub.add_argument("--bylaws", action="store_true", help="Also derive the dates printed on bylaw copies")
    sub.add_argument("--output", help="Write the plan here (must not exist)")
    sub.add_argument("--apply", action="store_true")
    sub.set_defaults(run=rebuild)

    sub = commands.add_parser("candidates", help="Propose address aliases and matter-to-bylaw links for review")
    source(sub)
    sub.add_argument("--today")
    sub.add_argument("--output", help="Write the proposals here (must not exist)")
    sub.add_argument("--apply", action="store_true")
    sub.set_defaults(run=candidates)

    for name in ("decide", "revert"):
        sub = commands.add_parser(name, help="Accept or reject a candidate" if name == "decide" else "Undo a decision")
        sub.add_argument("--id", type=int, required=True)
        sub.add_argument("--by", required=True, help="Who decided")
        if name == "decide":
            choice = sub.add_mutually_exclusive_group(required=True)
            choice.add_argument("--accept", action="store_true")
            choice.add_argument("--reject", dest="accept", action="store_false")
        sub.add_argument("--apply", action="store_true")
        sub.set_defaults(run=decide)
