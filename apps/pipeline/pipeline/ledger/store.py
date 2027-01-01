"""Keep the derived ledger in Postgres: plan first, write only when told to twice.

Every command prints a plan. Rows change only with ``--apply`` and RECORD_LEDGER_WRITES=1 in the
environment, and a rebuild must name its meetings: there is no blanket backfill. Derived rows are
replaced in place for the scope given; links an editor accepted are never touched by a rebuild.

Nothing stored is trusted past its source. The views check every claim and link on read, so a
correction takes effect before any rebuild. An editor's acceptance rests on a premise: accepting
needs the premise the reviewer saw and a census run at that moment that still derives it, and an
accepted link whose premise later changes is set aside, with its history kept, never re-approved.
"""
from __future__ import annotations

import hashlib
import json
import os
from datetime import datetime, timezone

from pipeline.ingestion.matter_matching import identifying, matter_identifiers, parse_compound_identifier
from pipeline.ledger.census import run_census, visible
from pipeline.ledger.corpus import load_streets
from pipeline.ledger.rules import FAILED, PASSED, RULE_VERSION, block_claims, decision_blocks, instruments, motion_claims, signed_claims, text_hash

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


def matter_text_hash(matter: dict) -> str:
    """What a matter's links are pinned to: its identifier and title. The views compute the same md5 on read."""
    return text_hash((matter.get("identifier") or "") + "|" + (matter.get("title") or ""))


def own_instruments(matter: dict) -> dict[str, str]:
    """instrument -> 'identifier' or 'title', for the bylaws and files a matter itself names.

    A bylaw a title names only as the one being amended ("Permissive Tax Exemption Bylaw No. 2147, Amendment No. 1,
    Bylaw No. 2207") is not the matter's: the amendment's topic must not be shown the parent bylaw's decisions. The
    decision rules already read motions that way, so a title is held to them. An identifier is an editor's own
    statement and is taken as written."""
    from_identifier = identifying(parse_compound_identifier(matter.get("identifier")))
    in_title = set(instruments(matter.get("title")))
    return {name: "identifier" if name in from_identifier else "title"
            for name in matter_identifiers(matter) if name in from_identifier or name in in_title}


def desired_matter_instruments(corpus: dict) -> list[tuple[int, str, str, str]]:
    """(matter, instrument, basis, hash of the identifier and title it was read from) for every visible matter."""
    return [(matter["id"], name, basis, matter_text_hash(matter))
            for matter in corpus.get("matters", []) if visible(matter)
            for name, basis in sorted(own_instruments(matter).items())]


_COLUMNS = ("municipality_id", "claim_key", "meeting_id", "motion_id", "document_section_id", "bylaw_id", "kind", "proposes",
            "stages", "result", "decided", "conditional", "conflict", "event_date", "date_kind", "quote", "source_offset",
            "source_hash", "rule_version")


def plan_rebuild(cursor, corpus: dict, *, meeting_ids: list[int], bylaws: bool) -> dict:
    """Compare what the rules derive for this scope with what is stored. Reads only."""
    cursor.execute("SELECT public.record_rule_version()")
    trusted = cursor.fetchone()[0]
    wanted = {row["claim_key"]: row for row in desired_claims(corpus, bylaws=bylaws)
              if (row["meeting_id"] in meeting_ids) or (bylaws and row["bylaw_id"])}
    cursor.execute("SELECT claim_key, is_current FROM record_claims_current WHERE municipality_id = %s AND (meeting_id = ANY(%s) OR (%s AND bylaw_id IS NOT NULL))",
                   (corpus["municipality_id"], list(meeting_ids), bylaws))
    found = dict(cursor.fetchall())
    # A stored claim that does not count is replaced even when the rules would derive the same key again, so a
    # rebuild always leaves every claim in its scope current.
    stored, stale = set(found), {key for key, current in found.items() if not current}
    links = set(desired_matter_instruments(corpus))
    cursor.execute("SELECT mi.matter_id, mi.instrument, mi.basis, mi.source_hash FROM matter_instruments mi JOIN matters m ON m.id = mi.matter_id "
                   "WHERE m.municipality_id = %s AND mi.basis <> 'editor'", (corpus["municipality_id"],))
    stored_links = {tuple(row) for row in cursor.fetchall()}
    cursor.execute("SELECT mi.matter_id, mi.instrument FROM matter_instruments mi JOIN matters m ON m.id = mi.matter_id "
                   "WHERE m.municipality_id = %s AND mi.basis = 'editor'", (corpus["municipality_id"],))
    editor = {tuple(row) for row in cursor.fetchall()}
    links = {link for link in links if link[:2] not in editor}
    return {"insert": [wanted[k] for k in sorted(wanted.keys() - (stored - stale))], "delete": sorted((stored - wanted.keys()) | stale),
            "unchanged": len(wanted.keys() & (stored - stale)), "link_insert": sorted(links - stored_links),
            "link_delete": sorted(stored_links - links), "scope": {"meeting_ids": sorted(meeting_ids), "bylaws": bylaws},
            # The database trusts claims of one rule version only. A checkout with other rules would write claims
            # that never count, or replace ones that do, so it may plan and may not write.
            "rule_version": {"rules": RULE_VERSION, "database": trusted}}


def apply_rebuild(cursor, plan: dict) -> None:
    versions = plan["rule_version"]
    if versions["rules"] != versions["database"]:
        raise ValueError(f"This checkout derives claims with {versions['rules']} and the database trusts {versions['database']}. "
                         "Bring the checkout and the migrations to the same rules; nothing was written.")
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
    """Leads from the census, as rows for record_link_candidates. Nothing here is a decision.

    Each lead carries its premise: the facts it rests on, and a fingerprint of them. Two leads with the same
    fingerprint rest on the same facts. A matter's dates and the other matters on its lot are evidence for the
    reviewer and are not part of the premise: they move without changing what is being proposed."""
    report = run_census(corpus, streets, today=today)
    city = corpus["municipality_id"]
    matters = {m["id"]: m for m in corpus.get("matters", [])}
    rows = []

    def add(row: dict, premise: dict) -> None:
        row["evidence"]["premise"] = premise
        rows.append({**row, "municipality_id": city, "premise_hash": _key(row["kind"], row["basis"], premise)})

    for pair in report["properties"]["suffix_pairs"]:
        proposal = pair["proposed_alias"]
        shown = {r["property_id"]: {"address": r["address"], "type": r["type"]} for r in pair["rows"]}
        for alias in proposal["alias_property_ids"] if proposal else []:
            add({"kind": "property_alias", "property_id": alias,
                 "alias_of_property_id": proposal["of_property_id"], "matter_id": None, "instrument": None,
                 "basis": "street_list_single_official_type",
                 "evidence": {"official_types": pair["official_types"], "rows": pair["rows"],
                              "same_coordinates": pair["same_coordinates"],
                              "note": "The City's street list has one type for this street name. The same coordinates are support, not proof."},
                 "candidate_key": _key("property_alias", alias, proposal["of_property_id"])},
                {"alias": {"property_id": alias, **shown[alias]},
                 "of": {"property_id": proposal["of_property_id"], **shown[proposal["of_property_id"]]},
                 "official_types": pair["official_types"]})
    for lead in report["continuation_candidates"]["proposed"]:
        matter = matters[lead["matter_id"]]
        add({"kind": "matter_instrument", "property_id": None, "alias_of_property_id": None,
             "matter_id": lead["matter_id"], "instrument": lead["instrument"],
             "basis": "only_instrument_decided_at_site_within_window:" + lead["site_match"],
             "evidence": {k: lead[k] for k in ("first_seen", "last_seen", "first_decision", "instrument_matter_id",
                                               "site_match", "same_site_matters")},
             "candidate_key": _key("matter_instrument", lead["matter_id"], lead["instrument"])},
            {"matter_id": lead["matter_id"], "matter_identifier": matter.get("identifier"), "matter_title": matter.get("title"),
             "matter_text_hash": matter_text_hash(matter), "instrument": lead["instrument"],
             "instrument_matter_id": lead["instrument_matter_id"], "site_match": lead["site_match"],
             "first_decision": lead["first_decision"]})
    return rows


def apply_candidates(cursor, rows: list[dict], municipality_id: int) -> dict:
    """Bring the queue in line with what the census proposes now.

    ``rows`` must come from the whole municipality. A new lead is added. A pending lead the census no longer proposes
    (the record was corrected, or the rules changed) is withdrawn, so nobody reviews a stale one, and it returns to
    pending if it is proposed again. A pending lead's evidence and premise are refreshed, which makes a fingerprint
    a reviewer took earlier useless.

    An accepted lead is an editor's decision about one premise. While the census derives that premise it is left
    alone. When the premise changes or the lead is no longer proposed, the acceptance is set aside: the link it
    added is removed, the journal keeps the acceptance and records what changed, and the lead waits for an editor
    again (pending) or is withdrawn. It is never accepted again without an editor. A rejected lead is never changed."""
    counts = {"added": 0, "withdrawn": 0, "restored": 0, "refreshed": 0, "set_aside": 0}
    cursor.execute("SELECT candidate_key, id, status, basis, evidence, premise_hash FROM record_link_candidates WHERE municipality_id = %s FOR UPDATE",
                   (municipality_id,))
    stored = {row[0]: row[1:] for row in cursor.fetchall()}
    wanted = {row["candidate_key"]: row for row in rows}

    def refresh(candidate_id: int, row: dict) -> None:
        cursor.execute("UPDATE record_link_candidates SET basis = %s, evidence = %s, premise_hash = %s WHERE id = %s",
                       (row["basis"], json.dumps(row["evidence"], default=str), row["premise_hash"], candidate_id))

    for key, row in wanted.items():
        evidence = json.dumps(row["evidence"], default=str)
        if key not in stored:
            cursor.execute(
                "INSERT INTO record_link_candidates (municipality_id, candidate_key, kind, property_id, alias_of_property_id, matter_id, "
                "instrument, basis, evidence, premise_hash) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s) ON CONFLICT (candidate_key) DO NOTHING",
                (row["municipality_id"], key, row["kind"], row["property_id"], row["alias_of_property_id"],
                 row["matter_id"], row["instrument"], row["basis"], evidence, row["premise_hash"]))
            counts["added"] += cursor.rowcount
            continue
        candidate_id, status, basis, old, premise = stored[key]
        if status == "accepted" and premise != row["premise_hash"]:
            _set_aside(cursor, candidate_id, "pending", "the record changed since this was accepted", old.get("premise"), row["evidence"]["premise"])
            refresh(candidate_id, row)
            counts["set_aside"] += 1
        elif status == "withdrawn":
            refresh(candidate_id, row)
            _journal(cursor, candidate_id, "pending", "census", {"reason": "proposed again by the census", "changed": []})
            counts["restored"] += 1
        elif status == "pending" and (basis, old, premise) != (row["basis"], json.loads(evidence), row["premise_hash"]):
            refresh(candidate_id, row)
            counts["refreshed"] += 1
    for key, (candidate_id, status, _basis, old, _premise) in stored.items():
        if key in wanted:
            continue
        if status == "pending":
            _journal(cursor, candidate_id, "withdrawn", "census", {"reason": "no longer proposed by the census", "changed": []})
            counts["withdrawn"] += 1
        elif status == "accepted":
            _set_aside(cursor, candidate_id, "withdrawn", "no longer proposed by the census", old.get("premise"), None)
            counts["set_aside"] += 1
    return counts


def _journal(cursor, candidate_id: int, entry: str, by: str, effect: dict, *, status: str | None = None) -> None:
    """Append one entry to a candidate's journal and set its status (``entry`` itself unless ``status`` is given)."""
    line = {"at": datetime.now(timezone.utc).isoformat(), "by": by, "status": entry, **effect}
    cursor.execute("UPDATE record_link_candidates SET status = %s, decided_by = %s, decided_at = now(), "
                   "journal = journal || %s::jsonb WHERE id = %s", (status or entry, by, json.dumps([line], default=str), candidate_id))


def _remove_link(cursor, candidate_id: int) -> list:
    cursor.execute("DELETE FROM matter_instruments WHERE candidate_id = %s RETURNING matter_id, instrument", (candidate_id,))
    removed = [list(row) for row in cursor.fetchall()]
    return [{"table": "matter_instruments", "deleted": removed}] if removed else []


def _set_aside(cursor, candidate_id: int, status: str, reason: str, was, now) -> None:
    """An acceptance whose premise no longer holds. The journal keeps the acceptance before this entry."""
    _journal(cursor, candidate_id, "set_aside", "census",
             {"reason": reason, "premise_accepted": was, "premise_now": now, "changed": _remove_link(cursor, candidate_id)}, status=status)


def decide_candidate(cursor, candidate_id: int, *, accept: bool, by: str, premise: str | None = None,
                     proposals: list[dict] | None = None) -> dict:
    """Accept or reject a pending candidate. Accepting a matter link adds one editor row to matter_instruments;
    accepting an alias only records that the two rows are one site. Neither merges matters or moves links.

    Accepting is a decision about evidence, so it is refused unless that evidence is both what the reviewer saw and
    what the record says now. ``premise`` is the fingerprint the reviewer read (at least 12 characters of
    premise_hash). ``proposals`` is ``desired_candidates`` run on the whole municipality for this decision. A lead
    the census no longer proposes, or proposes on another premise, cannot be accepted. Rejecting needs neither."""
    cursor.execute("SELECT kind, status, matter_id, instrument, candidate_key, premise_hash FROM record_link_candidates WHERE id = %s FOR UPDATE",
                   (candidate_id,))
    found = cursor.fetchone()
    if not found:
        raise ValueError("No such candidate")
    kind, status, matter_id, instrument, key, stored = found
    if status != "pending":
        raise ValueError(f"Candidate is {status}; only a pending candidate can be decided")
    effect: dict = {"changed": []}
    if accept:
        if not premise or len(premise) < 12 or proposals is None:
            raise ValueError("Accepting needs the premise you reviewed (record_link_candidates.premise_hash, 12 characters or more) "
                             "and the census's current proposals")
        if not stored.startswith(premise):
            raise ValueError(f"The evidence for this candidate changed after you reviewed it (its premise is now {stored[:12]}). Review it again.")
        now = next((row for row in proposals if row["candidate_key"] == key), None)
        if now is None:
            raise ValueError("The census no longer proposes this candidate: the record changed after it was proposed. "
                             "Run candidates --apply and review what it proposes now.")
        if now["premise_hash"] != stored:
            raise ValueError(f"The record changed after this candidate was proposed (the census now derives premise {now['premise_hash'][:12]}). "
                             "Run candidates --apply and review it again.")
        effect["premise"] = stored
        if kind == "matter_instrument":
            # The link is pinned to the matter as it reads in this transaction, which must be what the census read.
            cursor.execute("SELECT md5(coalesce(identifier, '') || '|' || coalesce(title, '')) FROM matters WHERE id = %s FOR SHARE", (matter_id,))
            pinned = cursor.fetchone()
            if not pinned or pinned[0] != now["evidence"]["premise"]["matter_text_hash"]:
                raise ValueError("The matter was changed while this was being decided. Run candidates --apply and review it again.")
            cursor.execute("INSERT INTO matter_instruments (matter_id, instrument, basis, candidate_id, source_hash) VALUES (%s, %s, 'editor', %s, %s) "
                           "ON CONFLICT (matter_id, instrument) DO NOTHING", (matter_id, instrument, candidate_id, pinned[0]))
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
    effect = {"changed": _remove_link(cursor, candidate_id)}
    _journal(cursor, candidate_id, "reverted", by, effect, status="pending")
    return effect


def ledger_status(cursor, municipality_id: int) -> dict:
    """What is stored and how much of it counts right now. Reads only.

    ``meetings_to_rebuild`` are the meetings holding a claim that no longer counts, and the meeting its source has
    moved to; name them to ``rebuild``. A meeting that was never derived is not listed: nothing is stored for it to
    be stale."""
    cursor.execute("SELECT public.record_rule_version()")
    out: dict = {"rule_version": {"rules": RULE_VERSION, "database": cursor.fetchone()[0]}}
    cursor.execute("SELECT coalesce(stale_reason, 'current'), count(*) FROM record_claims_current WHERE municipality_id = %s GROUP BY 1 ORDER BY 1",
                   (municipality_id,))
    out["claims"] = dict(cursor.fetchall())
    # The meeting the claim was derived under, and the meeting its source is filed under now when that moved.
    cursor.execute("SELECT DISTINCT meeting FROM record_claims_current c LEFT JOIN motions m ON m.id = c.motion_id "
                   "LEFT JOIN document_sections s ON s.id = c.document_section_id LEFT JOIN documents d ON d.id = s.document_id "
                   "CROSS JOIN LATERAL unnest(ARRAY[c.meeting_id, m.meeting_id, d.meeting_id]) AS meeting "
                   "WHERE c.municipality_id = %s AND c.stale_reason IS NOT NULL AND meeting IS NOT NULL ORDER BY 1", (municipality_id,))
    out["meetings_to_rebuild"] = [row[0] for row in cursor.fetchall()]
    cursor.execute("SELECT count(*) FROM record_claims_current WHERE municipality_id = %s AND stale_reason IS NOT NULL AND bylaw_id IS NOT NULL",
                   (municipality_id,))
    out["bylaw_copies_to_rebuild"] = cursor.fetchone()[0] > 0
    cursor.execute("SELECT basis, coalesce(stale_reason, 'current'), count(*) FROM matter_instruments_current WHERE municipality_id = %s "
                   "GROUP BY 1, 2 ORDER BY 1, 2", (municipality_id,))
    out["matter_links"] = {}
    for basis, state, count in cursor.fetchall():
        out["matter_links"].setdefault(basis, {})[state] = count
    cursor.execute("SELECT kind, status, count(*) FROM record_link_candidates WHERE municipality_id = %s GROUP BY 1, 2 ORDER BY 1, 2", (municipality_id,))
    out["candidates"] = {}
    for kind, state, count in cursor.fetchall():
        out["candidates"].setdefault(kind, {})[state] = count
    return out


def _may_write(args) -> bool:
    if not args.apply:
        print("Plan only. Nothing was written (add --apply and set RECORD_LEDGER_WRITES=1 to write).")
        return False
    if not writes_enabled():
        raise SystemExit(f"--apply needs {WRITE_FLAG}=1 in the environment; nothing was written")
    return True


def add_commands(commands, source, load_corpus, write_report) -> None:
    from pipeline.db import connect, run_write
    from pipeline.ledger.corpus import load_database

    def from_database(args, what: str) -> None:
        if args.fixture or args.inventory:
            raise SystemExit(f"{what} are written only from the database: a fixture or an inventory is not what the stored rows point at.")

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
                              "link_insert": len(plan["link_insert"]), "link_delete": len(plan["link_delete"]), "scope": plan["scope"],
                              "rule_version": plan["rule_version"]}))
            write_report(args.output, plan)
            if _may_write(args):
                from_database(args, "Claims")
                try:
                    run_write(lambda cursor: apply_rebuild(cursor, plan), connection)
                except ValueError as refused:
                    raise SystemExit(str(refused))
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
            from_database(args, "Candidates")
            print(json.dumps(run_write(lambda cursor: apply_candidates(cursor, rows, args.municipality_id)))
                  + " Rejected candidates, and accepted ones whose premise still holds, were left alone.")
        return 0

    def decide(args) -> int:
        if not _may_write(args):
            return 0
        if args.command == "revert":
            work = lambda cursor: revert_candidate(cursor, args.id, by=args.by)  # noqa: E731
        else:
            proposals = None
            if args.accept:
                # What the record supports at this moment, not at the last candidates run.
                connection = connect()
                try:
                    with connection.cursor() as cursor:
                        cursor.execute("SELECT municipality_id FROM record_link_candidates WHERE id = %s", (args.id,))
                        found = cursor.fetchone()
                    if not found:
                        raise SystemExit("No such candidate")
                    proposals = desired_candidates(load_database(connection, found[0]), load_streets())
                finally:
                    connection.close()
            work = lambda cursor: decide_candidate(cursor, args.id, accept=args.accept, by=args.by,  # noqa: E731
                                                   premise=args.premise, proposals=proposals)
        try:
            print(json.dumps(run_write(work), default=str))
        except ValueError as refused:
            raise SystemExit(f"{refused} Nothing was written.")
        return 0

    def status(args) -> int:
        connection = connect()
        try:
            with connection.cursor() as cursor:
                cursor.execute("SET TRANSACTION READ ONLY")
                print(json.dumps(ledger_status(cursor, args.municipality_id), indent=2))
        finally:
            connection.rollback()
            connection.close()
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

    sub = commands.add_parser("status", help="Read-only: how much of the stored ledger counts now, and which meetings to rebuild")
    sub.add_argument("--municipality-id", type=int, default=1)
    sub.set_defaults(run=status)

    for name in ("decide", "revert"):
        sub = commands.add_parser(name, help="Accept or reject a candidate" if name == "decide" else "Undo a decision")
        sub.add_argument("--id", type=int, required=True)
        sub.add_argument("--by", required=True, help="Who decided")
        if name == "decide":
            choice = sub.add_mutually_exclusive_group(required=True)
            choice.add_argument("--accept", action="store_true")
            choice.add_argument("--reject", dest="accept", action="store_false")
            sub.add_argument("--premise", help="With --accept: the premise_hash you reviewed (12 characters or more)")
        sub.add_argument("--apply", action="store_true")
        sub.set_defaults(run=decide)
