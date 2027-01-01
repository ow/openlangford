"""Load the rows the census and the ledger read: from Postgres (read-only), a fixture, or the parser inventory."""
from __future__ import annotations

import json
from pathlib import Path

STREETS = Path(__file__).resolve().parents[1] / "ingestion/data/langford-streets.json"

# Every statement is a plain SELECT. Columns are the ones in supabase/migrations (baseline 2026-11-05).
QUERIES = {
    "meetings": "SELECT id, meeting_date::text AS meeting_date, title FROM meetings WHERE municipality_id = %(city)s {meetings}",
    "agenda_items": "SELECT a.id, a.meeting_id, a.matter_id, a.item_order, a.title FROM agenda_items a "
                    "JOIN meetings m ON m.id = a.meeting_id WHERE m.municipality_id = %(city)s {meetings_m}",
    "motions": "SELECT o.id, o.meeting_id, o.agenda_item_id, o.text_content, o.result, o.disposition FROM motions o "
               "JOIN meetings m ON m.id = o.meeting_id WHERE m.municipality_id = %(city)s {meetings_m}",
    "sections": "SELECT s.id, s.document_id, d.meeting_id, s.agenda_item_id, s.section_text FROM document_sections s "
                "JOIN documents d ON d.id = s.document_id JOIN meetings m ON m.id = d.meeting_id "
                "WHERE m.municipality_id = %(city)s AND d.category ILIKE '%%minut%%' {meetings_m} ORDER BY s.document_id, s.section_order, s.id",
    "matters": "SELECT id, title, identifier, status, first_seen::text AS first_seen, last_seen::text AS last_seen, merged_into, "
               "coalesce(meta->>'hidden', 'false') = 'true' AS hidden FROM matters WHERE municipality_id = %(city)s",
    "bylaws": "SELECT id, bylaw_number, title, full_text FROM bylaws WHERE municipality_id = %(city)s",
    "properties": "SELECT id, slug, address, civic_number, street, hidden, (meta->>'merged_into')::bigint AS merged_into, "
                  "(geo->>'lat')::float8 AS lat, (geo->>'lng')::float8 AS lng FROM properties WHERE municipality_id = %(city)s",
    "property_links": "SELECT l.property_id, l.matter_id, l.agenda_item_id, l.hidden FROM property_links l "
                      "JOIN properties p ON p.id = l.property_id WHERE p.municipality_id = %(city)s",
}


def load_streets(path: Path = STREETS) -> list[str]:
    return json.loads(path.read_text())["streets"]


def load_database(connection, municipality_id: int, *, meeting_ids: list[int] | None = None) -> dict:
    """Read the corpus inside one read-only transaction. ``meeting_ids`` narrows the record tables only."""
    scope = {"meetings": "", "meetings_m": ""}
    args = {"city": municipality_id}
    if meeting_ids:
        args["meetings"] = list(meeting_ids)
        scope = {"meetings": "AND id = ANY(%(meetings)s)", "meetings_m": "AND m.id = ANY(%(meetings)s)"}
    corpus: dict = {"municipality_id": municipality_id}
    # One transaction that Postgres itself refuses to write in. It is set per transaction, never on the
    # session: a session-level setting would stay on a pooled backend and be handed to the next client.
    connection.rollback()
    try:
        with connection.cursor() as cursor:
            cursor.execute("SET TRANSACTION READ ONLY")
            for name, sql in QUERIES.items():
                cursor.execute(sql.format(**scope), args)
                columns = [c[0] for c in cursor.description]
                corpus[name] = [dict(zip(columns, row)) for row in cursor.fetchall()]
    finally:
        connection.rollback()
    return corpus


def load_fixture(path: str | Path) -> dict:
    return json.loads(Path(path).read_text())


def load_inventory(path: str | Path, whole_minutes: bool = False) -> dict:
    """The production parser's inventory of formal decisions as a corpus: each source block is one
    unattached minutes passage. It has no matters, so only the reading of decisions can be measured.

    A source block runs from one motion to the start of the next, so the heading over a motion is at the end of the
    block before it. With ``whole_minutes`` the blocks of one source document are joined in order into one section,
    which puts every heading back over its motion: the form in which headings can be compared with motions."""
    data = json.loads(Path(path).read_text())
    meetings = sorted({int(m["meeting_id"]) for m in data["canonical_motions"]})
    if whole_minutes:
        documents: dict[tuple, list[dict]] = {}
        for m in data["canonical_motions"]:
            documents.setdefault((int(m["meeting_id"]), m["source_sha256"]), []).append(m)
        sections = [{"id": index + 1, "document_id": index + 1, "meeting_id": meeting, "agenda_item_id": None, "source_file": rows[0].get("source_file"),
                     "section_text": "\n".join(m["source_block"] for m in sorted(rows, key=lambda m: m["source_order"]))}
                    for index, ((meeting, _), rows) in enumerate(sorted(documents.items()))]
    else:
        sections = [{"id": index + 1, "document_id": int(m["meeting_id"]), "meeting_id": int(m["meeting_id"]),
                     "agenda_item_id": None, "section_text": m["source_block"]}
                    for index, m in enumerate(data["canonical_motions"])]
    return {"municipality_id": 1, "meetings": [{"id": i, "meeting_date": None, "title": None} for i in meetings],
            "sections": sections, "inventory_parser_sha256": data.get("parser_sha256")}
