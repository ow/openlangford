"""Corrections to the record, and what the stored ledger then shows. Driven through the command line an operator uses
(``python -m pipeline.ledger ...``) against the production tables plus the record-ledger migration, applied unchanged.

The question each test asks: after a date, a bylaw number, a matter's title or a source row is corrected, can anything
stored before the correction still be read as evidence? Before a rebuild, with a pending lead, and with a link an
editor accepted.

Needs LEDGER_TEST_DATABASE_URL (see ledger_pg.py); skipped without it.
"""
import json
import re

import psycopg2
import pytest

from ledger_pg import FIXTURE, LEDGER_MIGRATION, MIGRATIONS, ROOT, production_database, seed  # noqa: F401  (production_database is a fixture)
from pipeline.ledger import rules, store
from pipeline.ledger.__main__ import main
from pipeline.ledger.census import derive_claims
from pipeline.ledger.corpus import load_database, load_fixture

SHARED = json.loads((ROOT / "shared/fixtures/legislative-decisions.json").read_text())
ADOPT_1891 = "That Council adopt Bylaw 1891."
SECTION_11654 = ('9. BYLAWS\n\na) BYLAW NO. 1891\n"Road Closure Bylaw No. 1891 (West Shore Parkway), 2020" (ADOPTION)\n\n'
                 f"MOVED BY: COUNCILLOR SZPAK\nSECONDED: COUNCILLOR SEATON\n\n{ADOPT_1891}\n\nCARRIED.")
ROAD_TITLE = 'BYLAW NO. 2025 "Road Regulation Bylaw No. 2021, Amendment No. 1, Bylaw No. 2025, 2022" (FIRST, SECOND AND THIRD READINGS)'


def review_cases() -> dict:
    """The cases Owen's production census runs turned up, as one small corpus.

    Real: section 42125's headings, motions and outcomes (June 15, 2015) and motions 7170 and 7171 under the item for
    Bylaw 1561; motions 8283 and 8288 both filed under item 3236, which is titled for Bylaw 2025, with item 3235 empty
    (July 18, 2022); Bylaw 1891's readings at item 6206 and its adoption only in unattached minutes section 11654,
    with item 2486 holding no motion (June 2020); topic 436 at 988 McCallum Road holding TUP20-0006, issued by motion
    2013, and TUP26-0007, only noticed by motion 9620. Made up: meeting ids, the other ids, titles and wording not
    quoted in those reports, and the text of the signed copy of Bylaw 2022."""
    def matter(matter_id, title, identifier):
        return {"id": matter_id, "title": title, "identifier": identifier, "status": "Active", "first_seen": "2015-01-01",
                "last_seen": "2026-12-08", "merged_into": None, "hidden": False}

    def item(item_id, meeting_id, matter_id, title):
        return {"id": item_id, "meeting_id": meeting_id, "matter_id": matter_id, "item_order": "9", "title": title}

    def motion(motion_id, meeting_id, item_id, text):
        return {"id": motion_id, "meeting_id": meeting_id, "agenda_item_id": item_id, "result": "CARRIED", "disposition": None, "text_content": text}

    meetings = {820: "2015-06-15", 700: "2022-07-18", 808: "2020-06-08", 829: "2020-06-29", 900: "2023-11-20", 901: "2026-12-08"}
    return {
        "municipality_id": 1,
        "meetings": [{"id": k, "meeting_date": v, "title": "Regular Council"} for k, v in meetings.items()],
        "matters": [
            matter(1561, "Zoning Amendment No. 421", "Bylaw 1561"),
            matter(1576, "Rezoning of 2207 Millstream Rd", "Bylaw 1576"),
            matter(2022, "Stormwater Utility Bylaw", "Bylaw 2022"),
            matter(2021, "Road Regulation Bylaw", "Bylaw 2021"),
            # No identifier: the link comes from the title, which names Bylaw 2021 only as the bylaw being amended.
            matter(2025, 'Road Regulation Bylaw No. 2021, Amendment No. 1, Bylaw No. 2025, 2022', None),
            matter(886, "Road Closure Bylaw No. 1891 (West Shore Parkway)", "Bylaw 1891"),
            matter(436, "Temporary use at 988 McCallum Road", "TUP20-0006; TUP26-0007"),
        ],
        "agenda_items": [
            item(7500, 820, 1561, 'e) Bylaw No. 1561 "Langford Zoning Bylaw, Amendment No. 421, 2015". (ADOPTION)'),
            item(3235, 700, 2022, 'BYLAW NO. 2022 "Stormwater Utility Bylaw No. 2022, 2022" (FIRST, SECOND AND THIRD READINGS)'),
            item(3236, 700, 2025, ROAD_TITLE),
            item(6206, 808, 886, "BYLAWS a) BYLAW NO. 1891 - Road Closure Bylaw No. 1891 (West Shore Parkway)"),
            item(2486, 829, 886, "BYLAWS a) BYLAW NO. 1891 - Road Closure Bylaw No. 1891 (West Shore Parkway) (ADOPTION)"),
            item(3104, 900, 436, "TUP20-0006 - 988 McCallum Road"),
            item(13767, 901, 436, "TUP26-0007 - 988 McCallum Road"),
        ],
        "motions": [
            motion(7170, 820, 7500, "That Council adopt Bylaw No. 1561."), motion(7171, 820, 7500, "That Council adopt Bylaw No. 1561."),
            motion(8283, 700, 3236, "That Council rescind first, second and third readings of Bylaw No. 2022; "
                                    "AND THAT Council give Bylaw No. 2022 first, second and third readings as amended."),
            motion(8288, 700, 3236, "That Council give Bylaw No. 2025 first, second and third readings."),
            motion(5101, 808, 6206, "That Council give Bylaw No. 1891 first, second and third readings."),
            motion(2013, 900, 3104, "That Council issue Temporary Use Permit No. TUP20-0006 for 988 McCallum Road for a period of three years."),
            motion(9620, 901, 13767, "That Council direct staff to provide notice that Council will consider issuing Temporary Use Permit "
                                     "No. TUP26-0007 for 988 McCallum Road."),
        ],
        "sections": [
            {"id": 42125, "document_id": 9002, "meeting_id": 820, "agenda_item_id": None,
             "section_text": next(r["text"] for r in SHARED["records"] if r["name"].startswith("Section 42125"))},
            {"id": 11654, "document_id": 4011, "meeting_id": 829, "agenda_item_id": None, "section_text": SECTION_11654},
        ],
        "bylaws": [{"id": 50, "bylaw_number": "2022", "title": "Stormwater Utility Bylaw No. 2022, 2022",
                    "full_text": "READ A FIRST TIME this 18th day of July, 2022. READ A SECOND TIME this 18th day of July, 2022. "
                                 "READ A THIRD TIME this 18th day of July, 2022."}],
        "properties": [], "property_links": [],
    }


ALL = ["820", "700", "808", "829", "900", "901"]


@pytest.fixture
def database(production_database):
    with production_database.cursor() as cursor:
        cursor.execute(LEDGER_MIGRATION.read_text())
    production_database.commit()
    return production_database


@pytest.fixture
def cli(database, monkeypatch, capsys):
    """Run the ledger's command line against the disposable database, as an operator would, and return the JSON it
    printed."""
    monkeypatch.setenv("DATABASE_URL", database.dsn)
    monkeypatch.setenv(store.WRITE_FLAG, "1")

    def run(*argv):
        database.rollback()
        capsys.readouterr()
        main(list(argv))
        printed = capsys.readouterr().out
        try:
            return json.loads(printed)  # status prints one indented object
        except ValueError:
            pass
        # The other commands print the plan on one line and, after a write, its result on another: the last one.
        found = [json.loads(line[:line.rindex("}") + 1]) for line in printed.splitlines() if line.startswith("{")]
        return found[-1] if found else printed
    return run


def sql(database, text, *args):
    database.rollback()
    with database.cursor() as c:
        c.execute(text, args)
        rows = c.fetchall() if c.description else None
    database.commit()
    return rows


def shown(database, matter_id):
    """What a consumer reading the matter's claims gets: one row per instrument and claim."""
    return sql(database, "SELECT instrument, ref, kind, decided, event_date::text FROM matter_record_claims WHERE matter_id = %s "
                         "ORDER BY instrument, event_date, ref, kind", matter_id)


def stale(database, where="true"):
    return sql(database, f"SELECT ref, stale_reason FROM record_claims_current WHERE {where} ORDER BY ref, kind")


def store_matches_the_census(database):
    """Every claim the view offers is the claim the census derives from the same rows, and the other way round:
    the same record, step, bylaw or file, and the same verdict on whether it is a decision or a contested record."""
    corpus = load_database(database, 1)
    derived = sorted((c["ref"], c["kind"], name, c["decided"], c.get("conflict"), c["date"])
                     for c in derive_claims(corpus) if c["result"] in rules.PASSED | rules.FAILED and c["date"] for name in c["instruments"])
    stored = sorted(sql(database, "SELECT ref, kind, instrument, decided, conflict, event_date::text FROM record_claims_read WHERE date_kind <> 'signed'"))
    assert [tuple(r) for r in stored] == derived
    return derived


# ---------- The review cases as stored, against the census ----------

def test_the_review_cases_are_stored_as_the_census_reads_them(database, cli):
    seed(database, review_cases())
    assert cli("rebuild", "--meeting", *ALL, "--bylaws", "--apply")["rule_version"] == {"rules": rules.RULE_VERSION, "database": rules.RULE_VERSION}
    derived = store_matches_the_census(database)
    # Section 42125: both motions are adoptions of Bylaw 1561. The heading for Bylaw 1576 gives that bylaw nothing.
    assert shown(database, 1576) == []
    assert shown(database, 1561) == [("Bylaw 1561", ref, "adopted", True, "2015-06-15") for ref in ("motion:7170", "motion:7171", "section:42125", "section:42125")]
    assert not [row for row in derived if row[2] == "Bylaw 1576"]
    # Item 3236: each motion belongs to the bylaw its words name, whatever item it is filed under.
    assert shown(database, 2025) == [("Bylaw 2025", "motion:8288", "reading", True, "2022-07-18")]
    assert shown(database, 2022) == [*[("Bylaw 2022", "bylaw:50", "signed_reading", False, "2022-07-18")] * 3,  # first, second, third
                                    ("Bylaw 2022", "motion:8283", "reading", True, "2022-07-18"), ("Bylaw 2022", "motion:8283", "rescinded", True, "2022-07-18")]
    assert sql(database, "SELECT DISTINCT filed_under_matter FROM matter_record_claims WHERE matter_id = 2022 AND ref = 'motion:8283'") == [(False,)]
    # The amendment's topic is not linked to the bylaw it amends, so the parent's decisions never reach it.
    assert sql(database, "SELECT matter_id, instrument, basis FROM matter_instruments WHERE matter_id IN (2021, 2025) ORDER BY 1") == [
        (2021, "Bylaw 2021", "identifier"), (2025, "Bylaw 2025", "title")]
    # Bylaw 1891: the adoption is in the unattached minutes only, and is evidence not filed under the matter.
    assert shown(database, 886) == [("Bylaw 1891", "motion:5101", "reading", True, "2020-06-08"), ("Bylaw 1891", "section:11654", "adopted", True, "2020-06-29")]
    assert sql(database, "SELECT filed_under_matter, other_adoption_dates FROM matter_record_claims WHERE matter_id = 886 AND kind = 'adopted'") == [(False, [])]
    # One topic, two permits: the 2023 issuance is TUP 20-0006's. TUP 26-0007 has a notice and no decision.
    assert shown(database, 436) == [("TUP 20-0006", "motion:2013", "issued", True, "2023-11-20"), ("TUP 26-0007", "motion:9620", "proposed", False, "2026-12-08")]
    assert sql(database, "SELECT count(*) FROM matter_record_claims WHERE matter_id = 436 AND instrument = 'TUP 26-0007' AND decided") == [(0,)]


def test_the_stored_view_agrees_with_the_census_on_the_fixture_and_on_the_contested_record(database, cli):
    """The pre-correction fixture, plus section 42150 and motion rows 7188 and 7189 (a heading that contradicts a
    carried motion, spread to the motion row of the same step, and a clean adoption later)."""
    corpus = load_fixture(FIXTURE)
    corpus["meetings"] += [{"id": 9001, "meeting_date": "2015-10-19", "title": "Regular Council"}, {"id": 9100, "meeting_date": "2016-05-16", "title": "Regular Council"}]
    corpus["sections"].append({"id": 42150, "meeting_id": 9001, "agenda_item_id": None, "document_id": 9150,
                               "section_text": next(r["text"] for r in SHARED["records"] if r["name"].startswith("Section 42150"))})
    corpus["matters"].append({"id": 1596, "title": "Bylaw No. 1596", "identifier": "Bylaw 1596", "status": "Adopted", "first_seen": "2015-10-19",
                              "last_seen": "2016-05-16", "merged_into": None, "hidden": False})
    corpus["agenda_items"] += [{"id": 17188, "meeting_id": 9001, "matter_id": 1596, "item_order": "9", "title": "j) Bylaw No. 1596"},
                               {"id": 27188, "meeting_id": 9100, "matter_id": 1596, "item_order": "9", "title": "Bylaw No. 1596 (ADOPTION)"}]
    corpus["motions"] += [{"id": 7188, "meeting_id": 9001, "agenda_item_id": 17188, "result": "CARRIED", "disposition": None, "text_content": "That Council adopt Bylaw No. 1596."},
                          {"id": 3683, "meeting_id": 9100, "agenda_item_id": 27188, "result": "CARRIED", "disposition": None, "text_content": "That Council adopt Bylaw No. 1596."}]
    seed(database, corpus)
    cli("rebuild", "--meeting", *[str(m["id"]) for m in corpus["meetings"]], "--apply")
    derived = store_matches_the_census(database)
    heading = "the heading over this motion says FIRST READING"
    assert [row for row in derived if row[2] == "Bylaw 1596"] == [
        ("motion:3683", "adopted", "Bylaw 1596", True, None, "2016-05-16"),
        ("motion:7188", "adopted", "Bylaw 1596", False, f"{heading} (section:42150, the same step at the same meeting)", "2015-10-19"),
        ("section:42150", "adopted", "Bylaw 1596", False, heading, "2015-10-19")]


def test_a_title_naming_the_bylaw_it_amends_links_the_matter_to_the_amending_bylaw_only():
    tax = {"id": 1, "identifier": None, "title": "City of Langford Permissive Tax Exemption Bylaw No. 2147, Amendment No. 1, Bylaw No. 2207, 2024"}
    assert store.own_instruments(tax) == {"Bylaw 2207": "title"}
    # An identifier is an editor's statement and is taken as written, including two permits on one topic.
    assert store.own_instruments({"identifier": "TUP20-0006; TUP26-0007", "title": "988 McCallum Road"}) == {"TUP 20-0006": "identifier", "TUP 26-0007": "identifier"}
    assert store.own_instruments({"identifier": "Bylaw 2147; Bylaw 2207", "title": tax["title"]}) == {"Bylaw 2147": "identifier", "Bylaw 2207": "identifier"}
    assert store.own_instruments({"identifier": None, "title": "Rezoning of 2207 Millstream Rd (Bylaw No. 1576)"}) == {"Bylaw 1576": "title"}


# ---------- Older rules are not trusted ----------

def test_the_migration_trusts_exactly_the_rules_in_the_code():
    """The database trusts one rule version. It must be the one both rule sets carry, or claims written by this
    checkout would never count. The last definition in the migrations, in file order, is the one in force."""
    declared = [m.group(1) for path in sorted(MIGRATIONS.glob("*.sql"))
                for m in re.finditer(r"FUNCTION public\.record_rule_version\(\).*?SELECT '([^']+)'::text", path.read_text(), re.S)]
    assert declared and declared[-1] == rules.RULE_VERSION
    web = (ROOT / "apps/web/app/services/record-decisions.server.ts").read_text()
    assert re.search(r'export const RULE_VERSION = "([^"]+)"', web).group(1) == rules.RULE_VERSION


def test_claims_derived_by_older_rules_stop_counting_until_their_meeting_is_rebuilt(database, cli):
    seed(database, review_cases())
    cli("rebuild", "--meeting", *ALL, "--apply")
    assert ("Bylaw 1891", "section:11654", "adopted", True, "2020-06-29") in shown(database, 886)
    # As if meeting 829 had been derived before the rules changed.
    sql(database, "UPDATE record_claims SET rule_version = 'legislative-decisions-v3' WHERE meeting_id = 829")
    assert stale(database, "meeting_id = 829") == [("section:11654", "rule_version")]
    assert shown(database, 886) == [("Bylaw 1891", "motion:5101", "reading", True, "2020-06-08")]
    status = cli("status")
    assert status["claims"] == {"current": 10, "rule_version": 1} and status["meetings_to_rebuild"] == [829]
    plan = cli("rebuild", "--meeting", "829")
    assert (plan["insert"], plan["delete"], plan["unchanged"]) == (1, 1, 0)
    cli("rebuild", "--meeting", "829", "--apply")
    assert cli("status")["claims"] == {"current": 11}
    assert ("Bylaw 1891", "section:11654", "adopted", True, "2020-06-29") in shown(database, 886)


def test_a_checkout_with_other_rules_than_the_database_trusts_may_plan_and_may_not_write(database, cli):
    seed(database, review_cases())
    cli("rebuild", "--meeting", *ALL, "--apply")
    before = sql(database, "SELECT id, claim_key FROM record_claims ORDER BY id")
    # The rules moved on in the database (a later migration) and this checkout is behind.
    sql(database, "CREATE OR REPLACE FUNCTION public.record_rule_version() RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT 'legislative-decisions-v99'::text $$")
    # Nothing derived by this checkout's rules counts, for any matter, before anyone rebuilds.
    assert [shown(database, m) for m in (886, 1561, 2022, 2025, 436)] == [[], [], [], [], []]
    status = cli("status")
    assert status["rule_version"] == {"rules": rules.RULE_VERSION, "database": "legislative-decisions-v99"} and status["claims"] == {"rule_version": 11}
    with pytest.raises(SystemExit, match="derives claims with legislative-decisions-v4 and the database trusts legislative-decisions-v99"):
        cli("rebuild", "--meeting", "829", "--apply")
    assert sql(database, "SELECT id, claim_key FROM record_claims ORDER BY id") == before


# ---------- Edited, moved and deleted sources ----------

ADOPTION = ("Bylaw 1891", "section:11654", "adopted", True, "2020-06-29")


@pytest.mark.parametrize("correction, reason, after_rebuild", [
    # The minutes are re-imported with another bylaw number: the adoption is not Bylaw 1891's any more.
    ("UPDATE document_sections SET section_text = replace(section_text, '1891', '1895') WHERE id = 11654", "source_changed", "moved"),
    # The meeting is re-dated.
    ("UPDATE meetings SET meeting_date = '2020-06-30' WHERE id = 829", "meeting_date_changed", "redated"),
    # The document turns out to be an agenda package, which is never read as a record of decisions.
    ("UPDATE documents SET category = 'Agenda' WHERE id = 4011", "not_minutes", "gone"),
    # The document is re-filed under another meeting.
    ("UPDATE documents SET meeting_id = 808 WHERE id = 4011", "meeting_changed", "refiled"),
    # The document row is deleted and its section left behind.
    ("DELETE FROM documents WHERE id = 4011", "source_missing", "gone"),
])
def test_a_corrected_minutes_section_stops_substantiating_the_adoption_before_any_rebuild(database, cli, correction, reason, after_rebuild):
    seed(database, review_cases())
    cli("rebuild", "--meeting", *ALL, "--apply")
    assert ADOPTION in shown(database, 886)
    sql(database, correction)
    # At once, with nothing rebuilt: the stored adoption is not offered, and the status says why and where.
    assert stale(database, "document_section_id = 11654") == [("section:11654", reason)]
    assert [row for row in shown(database, 886) if row[2] == "adopted"] == []
    status = cli("status")
    # The status names the meetings to rebuild: the one the claim was derived under, and the one its source moved to.
    assert status["claims"] == {"current": 10, reason: 1} and status["meetings_to_rebuild"] == ([808, 829] if after_rebuild == "refiled" else [829])
    cli("rebuild", "--meeting", *map(str, status["meetings_to_rebuild"]), "--apply")
    status = cli("status")
    assert status["claims"] == {"current": 10 if after_rebuild == "gone" else 11} and status["meetings_to_rebuild"] == []
    adoptions = [row for row in shown(database, 886) if row[2] == "adopted"]
    assert adoptions == {"redated": [("Bylaw 1891", "section:11654", "adopted", True, "2020-06-30")],
                         "refiled": [("Bylaw 1891", "section:11654", "adopted", True, "2020-06-08")]}.get(after_rebuild, [])
    if after_rebuild == "moved":  # the claim now belongs to Bylaw 1895, which no matter here names
        assert sql(database, "SELECT instrument, ref, decided FROM record_claims_read WHERE ref = 'section:11654'") == [("Bylaw 1895", "section:11654", True)]
    store_matches_the_census(database)


@pytest.mark.parametrize("correction, reason", [
    ("UPDATE motions SET text_content = 'That Council give Bylaw No. 1895 first, second and third readings.' WHERE id = 5101", "source_changed"),
    ("UPDATE motions SET result = 'DEFEATED' WHERE id = 5101", "source_changed"),
    # The item's title prints the stage the motion is read under, so it is part of the motion's source.
    ("UPDATE agenda_items SET title = title || ' (ADOPTION)' WHERE id = 6206", "source_changed"),
    ("UPDATE motions SET meeting_id = 829 WHERE id = 5101", "meeting_changed"),
    ("UPDATE meetings SET meeting_date = NULL WHERE id = 808", "meeting_date_changed"),
])
def test_a_corrected_motion_row_stops_substantiating_its_step_before_any_rebuild(database, cli, correction, reason):
    seed(database, review_cases())
    cli("rebuild", "--meeting", *ALL, "--apply")
    sql(database, "ALTER TABLE meetings ALTER COLUMN meeting_date DROP NOT NULL")
    sql(database, correction)
    assert stale(database, "motion_id = 5101") == [("motion:5101", reason)]
    assert [row for row in shown(database, 886) if row[1] == "motion:5101"] == []
    assert ADOPTION in shown(database, 886)  # the other record of the bylaw is untouched
    cli("rebuild", "--meeting", "808", "829", "--apply")
    assert cli("status")["claims"].keys() == {"current"}
    store_matches_the_census(database)


def test_a_deleted_source_takes_its_claims_with_it(database, cli):
    seed(database, review_cases())
    cli("rebuild", "--meeting", *ALL, "--bylaws", "--apply")
    sql(database, "DELETE FROM document_sections WHERE id = 11654")
    sql(database, "DELETE FROM motions WHERE id = 8283")
    sql(database, "DELETE FROM bylaws WHERE id = 50")
    sql(database, "DELETE FROM meetings WHERE id = 900")
    assert sql(database, "SELECT count(*) FROM record_claims WHERE document_section_id = 11654 OR motion_id IN (8283, 2013) OR bylaw_id = 50") == [(0,)]
    assert shown(database, 2022) == [] and shown(database, 436) == [("TUP 26-0007", "motion:9620", "proposed", False, "2026-12-08")]
    assert [row for row in shown(database, 886) if row[2] == "adopted"] == []
    # No instrument row is left pointing at a claim that is gone.
    assert sql(database, "SELECT count(*) FROM record_claim_instruments i LEFT JOIN record_claims c ON c.id = i.claim_id WHERE c.id IS NULL") == [(0,)]


def test_a_renumbered_bylaw_copy_and_a_renumbered_matter_never_meet_on_the_old_number(database, cli):
    """The signed copy of Bylaw 2022 is corrected to another number while the matter still says 2022, then the
    matter is corrected too. At no point do the copy's dates count for a number it does not carry."""
    seed(database, review_cases())
    cli("rebuild", "--meeting", "700", "--bylaws", "--apply")
    signed = lambda matter: [row for row in shown(database, matter) if row[1] == "bylaw:50"]  # noqa: E731
    assert len(signed(2022)) == 3  # first, second and third reading, each its own dated line
    sql(database, "UPDATE bylaws SET bylaw_number = '2023' WHERE id = 50")
    assert signed(2022) == [] and stale(database, "bylaw_id = 50") == [("bylaw:50", "source_changed")] * 3
    assert cli("status")["bylaw_copies_to_rebuild"] is True
    sql(database, "UPDATE matters SET identifier = 'Bylaw 2023' WHERE id = 2022")
    # The matter's own link is off too until it is rebuilt: its stored link still says Bylaw 2022.
    assert shown(database, 2022) == []
    assert cli("status")["matter_links"]["identifier"] == {"current": 6, "matter_text_changed": 1}
    cli("rebuild", "--bylaws", "--apply")
    assert signed(2022) == [("Bylaw 2023", "bylaw:50", "signed_reading", False, "2022-07-18")] * 3
    # Motion 8283 is still about Bylaw 2022, which the matter no longer names.
    assert {row[1] for row in shown(database, 2022)} == {"bylaw:50"}


# ---------- Scoped, repeatable rebuilds ----------

def test_a_rebuild_touches_only_the_meetings_named_and_repeating_it_changes_nothing(database, cli):
    seed(database, review_cases())
    first = cli("rebuild", "--meeting", *ALL, "--bylaws", "--apply")
    assert (first["insert"], first["delete"], first["link_insert"], first["link_delete"]) == (14, 0, 8, 0)
    rows = lambda: sql(database, "SELECT id, claim_key, created_at FROM record_claims ORDER BY id")  # noqa: E731
    links = lambda: sql(database, "SELECT matter_id, instrument, basis, source_hash, created_at FROM matter_instruments ORDER BY 1, 2")  # noqa: E731
    before, linked = rows(), links()
    again = cli("rebuild", "--meeting", *ALL, "--bylaws", "--apply")
    assert (again["insert"], again["delete"], again["unchanged"], again["link_insert"], again["link_delete"]) == (0, 0, 14, 0, 0)
    assert rows() == before and links() == linked
    # One meeting is corrected and rebuilt: every other meeting's rows are the same rows, not copies.
    sql(database, "UPDATE meetings SET meeting_date = '2020-06-30' WHERE id = 829")
    only = cli("rebuild", "--meeting", "829", "--apply")
    assert (only["insert"], only["delete"], only["unchanged"], only["scope"]) == (1, 1, 0, {"meeting_ids": [829], "bylaws": False})
    assert len([r for r in rows() if r in before]) == len(before) - 1
    assert links() == linked
    # A plan without --apply, and a plan from a fixture, write nothing.
    sql(database, "UPDATE meetings SET meeting_date = '2020-07-01' WHERE id = 829")
    kept = rows()
    planned = cli("rebuild", "--meeting", "829")
    assert (planned["insert"], planned["delete"]) == (1, 1) and rows() == kept
    with pytest.raises(SystemExit, match="written only from the database"):
        cli("rebuild", "--meeting", "829", "--fixture", str(FIXTURE), "--apply")
    assert rows() == kept


# ---------- Leads and links an editor decides ----------

@pytest.fixture
def lead(database, cli):
    """The pre-correction fixture with its ledger derived and its leads proposed: matter 1857 (the 2017 proposal at
    2844 Millstream, no bylaw of its own) is offered Bylaw 1748, which matter 321 owns. Returns the lead's id."""
    seed(database, load_fixture(FIXTURE))
    cli("rebuild", "--meeting", "62", "364", "152", "500", "--apply")
    assert cli("candidates", "--apply")["added"] == 3
    return sql(database, "SELECT id FROM record_link_candidates WHERE matter_id = 1857")[0][0]


def candidate(database, candidate_id):
    status, premise, journal = sql(database, "SELECT status, premise_hash, journal FROM record_link_candidates WHERE id = %s", candidate_id)[0]
    return status, premise[:12], [entry["status"] for entry in journal]


def editor_links(database):
    return sql(database, "SELECT matter_id, instrument FROM matter_instruments WHERE basis = 'editor' ORDER BY 1, 2")


def decide(cli, candidate_id, premise=None, accept=True):
    argv = ["decide", "--id", str(candidate_id), "--by", "editor@example.test", "--accept" if accept else "--reject", "--apply"]
    return cli(*argv, *(["--premise", premise] if premise else []))


BYLAW_1748 = [("Bylaw 1748", "motion:1500", "reading"), ("Bylaw 1748", "motion:1550", "reading"), ("Bylaw 1748", "motion:1595", "adopted"),
              ("Bylaw 1748", "section:11626", "adopted")]
claims_of = lambda database, matter=1857: [row[:3] for row in shown(database, matter)]  # noqa: E731


@pytest.mark.parametrize("correction, refusal", [
    # The matter is retitled. The census still offers the bylaw, on another premise than the reviewer read.
    ("UPDATE matters SET title = 'Rezoning of 2844 Millstream Road to permit a four-storey building' WHERE id = 1857", "record changed after this candidate was proposed"),
    # The matter is given a file of its own: the census no longer offers it any bylaw.
    ("UPDATE matters SET identifier = 'Z17-0042' WHERE id = 1857", "no longer proposes this candidate"),
    # The bylaw's first decision is re-dated.
    ("UPDATE meetings SET meeting_date = meeting_date + 1 WHERE id = (SELECT meeting_id FROM motions WHERE id = 1500)", "record changed after this candidate was proposed"),
    # The bylaw is moved to another topic.
    ("UPDATE matters SET identifier = 'Bylaw 1750', title = 'Rezoning (Bylaw No. 1750)' WHERE id = 321", "no longer proposes this candidate"),
])
def test_an_approval_of_evidence_that_changed_before_it_was_given_is_refused(database, cli, lead, correction, refusal):
    """The reviewer reads a pending lead, the record is corrected, and the approval arrives afterwards. No candidates
    run happens in between: the lead is still 'pending' with the old evidence, and it must not be accepted."""
    _, seen, _ = candidate(database, lead)
    sql(database, correction)
    with pytest.raises(SystemExit, match=refusal):
        decide(cli, lead, seen)
    assert candidate(database, lead) == ("pending", seen, []) and editor_links(database) == [] and claims_of(database) == []


@pytest.mark.parametrize("correction, refusal", [
    # The alias row's address is corrected to another lot: the two rows are no longer a pair.
    ("UPDATE properties SET address = '2850 Millstream Avenue', civic_number = '2850' WHERE id = 943", "no longer proposes this candidate"),
    # The row it would alias to is rewritten. Still a pair, and no longer the address the reviewer read.
    ("UPDATE properties SET address = '2844 Millstream Rd' WHERE id = 680", "record changed after this candidate was proposed"),
])
def test_an_alias_approval_is_refused_when_either_address_changed_before_it_was_given(database, cli, lead, correction, refusal):
    alias = sql(database, "SELECT id FROM record_link_candidates WHERE property_id = 943")[0][0]
    _, seen, _ = candidate(database, alias)
    sql(database, correction)
    with pytest.raises(SystemExit, match=refusal):
        decide(cli, alias, seen)
    assert candidate(database, alias) == ("pending", seen, [])


def test_an_approval_needs_the_evidence_the_reviewer_read_and_a_refreshed_lead_makes_an_old_reading_useless(database, cli, lead):
    _, seen, _ = candidate(database, lead)
    for premise in (None, "0" * 12, seen[:8]):
        with pytest.raises(SystemExit, match="Accepting needs the premise|changed after you reviewed it"):
            decide(cli, lead, premise)
    # The record changes and the queue is refreshed. The reviewer's earlier reading no longer opens anything.
    sql(database, "UPDATE matters SET title = 'Rezoning of 2844 Millstream Road to permit a four-storey building' WHERE id = 1857")
    assert cli("candidates", "--apply")["refreshed"] == 1
    _, now, _ = candidate(database, lead)
    assert now != seen
    with pytest.raises(SystemExit, match=f"changed after you reviewed it \\(its premise is now {now}\\)"):
        decide(cli, lead, seen)
    assert editor_links(database) == []
    # Read again and approved: one link, pinned to the matter as it now reads.
    assert decide(cli, lead, now)["changed"] == [{"table": "matter_instruments", "inserted": [1857, "Bylaw 1748"]}]
    assert candidate(database, lead) == ("accepted", now, ["accepted"]) and claims_of(database) == BYLAW_1748
    # Rejecting needs no premise: saying no to a lead cannot surface anything.
    other = sql(database, "SELECT id FROM record_link_candidates WHERE property_id = 943")[0][0]
    decide(cli, other, accept=False)
    assert candidate(database, other)[0] == "rejected"


def test_an_accepted_link_stops_applying_when_the_matter_is_corrected_and_is_never_approved_again_by_itself(database, cli, lead):
    _, seen, _ = candidate(database, lead)
    decide(cli, lead, seen)
    assert claims_of(database) == BYLAW_1748
    # The matter is corrected: it was about another bylaw all along.
    original = sql(database, "SELECT title FROM matters WHERE id = 1857")[0][0]
    sql(database, "UPDATE matters SET title = 'Rezoning of 2850 Millstream Road (Bylaw No. 1760)' WHERE id = 1857")
    # At once, before any candidates run or rebuild: the accepted link shows nothing, and the status says why.
    assert claims_of(database) == []
    assert sql(database, "SELECT stale_reason FROM matter_instruments_current WHERE matter_id = 1857") == [("matter_text_changed",)]
    assert cli("status")["matter_links"]["editor"] == {"matter_text_changed": 1}
    # A rebuild gives the matter the bylaw it now names and leaves the editor's row alone; it still shows nothing of 1748.
    cli("rebuild", "--meeting", "152", "--apply")
    assert claims_of(database) == [] and editor_links(database) == [(1857, "Bylaw 1748")]
    # The next candidates run sets the acceptance aside. The decision and what it changed stay in the journal.
    assert cli("candidates", "--apply")["set_aside"] == 1
    assert candidate(database, lead)[::2] == ("withdrawn", ["accepted", "set_aside"]) and editor_links(database) == []
    journal = sql(database, "SELECT journal FROM record_link_candidates WHERE id = %s", lead)[0][0]
    assert journal[0]["by"] == "editor@example.test" and journal[0]["changed"] == [{"table": "matter_instruments", "inserted": [1857, "Bylaw 1748"]}]
    assert journal[1]["by"] == "census" and journal[1]["reason"] == "no longer proposed by the census"
    assert journal[1]["changed"] == [{"table": "matter_instruments", "deleted": [[1857, "Bylaw 1748"]]}]
    assert journal[1]["premise_accepted"]["matter_title"] == original and journal[1]["premise_now"] is None
    # The correction is taken back. The lead is proposed again and waits for an editor: it is not accepted, and the
    # matter shows nothing until someone decides.
    sql(database, "UPDATE matters SET title = %s WHERE id = 1857", original)
    assert cli("candidates", "--apply")["restored"] == 1
    assert candidate(database, lead)[::2] == ("pending", ["accepted", "set_aside", "pending"])
    assert claims_of(database) == [] and editor_links(database) == []
    with pytest.raises(SystemExit, match="Accepting needs the premise"):
        decide(cli, lead)
    decide(cli, lead, candidate(database, lead)[1])
    assert candidate(database, lead)[::2] == ("accepted", ["accepted", "set_aside", "pending", "accepted"]) and claims_of(database) == BYLAW_1748


def test_an_accepted_link_is_set_aside_when_the_bylaws_record_is_corrected_and_waits_for_an_editor(database, cli, lead):
    """The correction is to the bylaw's side of the premise: its first decision is re-dated. The census still
    proposes the lead, on the new date, so the acceptance is set aside to pending with the new evidence."""
    _, seen, _ = candidate(database, lead)
    decide(cli, lead, seen)
    sql(database, "UPDATE meetings SET meeting_date = meeting_date + 1 WHERE id = (SELECT meeting_id FROM motions WHERE id = 1500)")
    # On read, at once: the re-dated meeting's claim is off for every matter, the accepted one included.
    assert ("Bylaw 1748", "motion:1500", "reading") not in claims_of(database) and ("Bylaw 1748", "motion:1500", "reading") not in claims_of(database, 321)
    assert cli("candidates", "--apply")["set_aside"] == 1
    status, now, journal = candidate(database, lead)
    assert (status, journal) == ("pending", ["accepted", "set_aside"]) and now != seen
    assert editor_links(database) == [] and claims_of(database) == []
    entry = sql(database, "SELECT journal->1 FROM record_link_candidates WHERE id = %s", lead)[0][0]
    assert entry["reason"] == "the record changed since this was accepted"
    assert entry["premise_accepted"]["first_decision"] != entry["premise_now"]["first_decision"]
    # A second run changes nothing more, and the old approval cannot be replayed.
    assert cli("candidates", "--apply") == {"added": 0, "withdrawn": 0, "restored": 0, "refreshed": 0, "set_aside": 0}
    with pytest.raises(SystemExit, match="changed after you reviewed it"):
        decide(cli, lead, seen)


def test_an_editors_decisions_and_their_history_survive_runs_reverts_and_rebuilds(database, cli, lead):
    _, seen, _ = candidate(database, lead)
    alias = sql(database, "SELECT id FROM record_link_candidates WHERE property_id = 943")[0][0]
    decide(cli, alias, accept=False)
    decide(cli, lead, seen)
    lengths = [1]
    grew = lambda: lengths.append(sql(database, "SELECT jsonb_array_length(journal) FROM record_link_candidates WHERE id = %s", lead)[0][0]) or lengths[-1] >= lengths[-2]  # noqa: E731
    # Nothing changed in the record: runs and rebuilds leave both decisions exactly as they are.
    for _ in range(2):
        assert cli("candidates", "--apply") == {"added": 0, "withdrawn": 0, "restored": 0, "refreshed": 0, "set_aside": 0}
        cli("rebuild", "--meeting", "62", "364", "152", "500", "--apply")
    assert candidate(database, lead) == ("accepted", seen, ["accepted"]) and claims_of(database) == BYLAW_1748 and grew()
    # Evidence that is not part of the premise moves (the matter is seen again): the acceptance stands.
    sql(database, "UPDATE matters SET last_seen = '2017-11-28' WHERE id = 1857")
    assert cli("candidates", "--apply")["set_aside"] == 0 and candidate(database, lead)[0] == "accepted"
    # A rejection is never reopened, whatever happens to the record.
    sql(database, "UPDATE properties SET address = '2844 Millstream Avenue, Langford' WHERE id = 943")
    cli("candidates", "--apply")
    assert candidate(database, alias)[::2] == ("rejected", ["rejected"])
    # Undo removes exactly what the acceptance added, keeps the history, and does not re-approve.
    assert cli("revert", "--id", str(lead), "--by", "editor@example.test", "--apply")["changed"] == [{"table": "matter_instruments", "deleted": [[1857, "Bylaw 1748"]]}]
    assert candidate(database, lead)[::2] == ("pending", ["accepted", "reverted"]) and claims_of(database) == [] and grew()
    cli("candidates", "--apply")
    assert candidate(database, lead)[0] == "pending" and claims_of(database) == []
    with pytest.raises(SystemExit, match="Only a decided candidate can be reverted"):
        cli("revert", "--id", str(lead), "--by", "editor@example.test", "--apply")
    # Nothing was merged, moved or relinked by any of it.
    assert sql(database, "SELECT merged_into FROM matters WHERE id IN (1857, 321)") == [(None,), (None,)]


def test_a_link_left_behind_without_a_decision_in_force_applies_to_nothing(database, cli, lead):
    """Belt and braces for any path that changes a candidate's status without removing its link (a hand edit in
    Studio): the view asks for the decision, not only for the row."""
    _, seen, _ = candidate(database, lead)
    decide(cli, lead, seen)
    sql(database, "UPDATE record_link_candidates SET status = 'pending' WHERE id = %s", lead)
    assert editor_links(database) == [(1857, "Bylaw 1748")] and claims_of(database) == []
    assert cli("status")["matter_links"]["editor"] == {"decision_not_in_force": 1}
    # An editor's row cannot be made without a candidate, or without the text it is pinned to.
    for broken in ("INSERT INTO matter_instruments (matter_id, instrument, basis, source_hash) VALUES (1857, 'Bylaw 1', 'editor', 'x')",
                   "INSERT INTO matter_instruments (matter_id, instrument, basis, candidate_id) VALUES (1857, 'Bylaw 1', 'editor', 1)"):
        with pytest.raises(psycopg2.Error):
            sql(database, broken)
        database.rollback()


# ---------- Who can read it ----------

RELATIONS = ("record_claims", "record_claim_instruments", "record_link_candidates", "matter_instruments", "record_claims_current",
             "record_claims_read", "matter_instruments_current", "matter_record_claims")


def test_public_roles_can_read_nothing_even_if_a_grant_is_added_by_mistake(database, cli):
    seed(database, review_cases())
    cli("rebuild", "--meeting", *ALL, "--apply")
    for role in ("anon", "authenticated"):
        for relation in RELATIONS:
            with database.cursor() as c:
                c.execute(f"SET LOCAL ROLE {role}")
                with pytest.raises(psycopg2.errors.InsufficientPrivilege):
                    c.execute(f"SELECT count(*) FROM public.{relation}")
            database.rollback()
        with database.cursor() as c:
            c.execute(f"SET LOCAL ROLE {role}")
            with pytest.raises(psycopg2.errors.InsufficientPrivilege):
                c.execute("SELECT public.record_rule_version()")
        database.rollback()
    # A mistaken GRANT still shows no rows: the tables have row security and no policy, and the views run as the reader.
    with database.cursor() as c:
        c.execute("GRANT SELECT ON ALL TABLES IN SCHEMA public TO anon; GRANT EXECUTE ON FUNCTION public.record_rule_version() TO anon")
        c.execute("SELECT count(*) FROM public.matter_record_claims")
        assert c.fetchone()[0] > 0
        c.execute("SET LOCAL ROLE anon")
        for relation in RELATIONS:
            c.execute(f"SELECT count(*) FROM public.{relation}")
            assert c.fetchone()[0] == 0, relation
        for write in ("INSERT INTO public.matter_instruments (matter_id, instrument, basis, source_hash) VALUES (886, 'Bylaw 1', 'title', 'x')",
                      "UPDATE public.record_claims SET decided = true", "DELETE FROM public.record_link_candidates"):
            c.execute("SAVEPOINT attempt")
            with pytest.raises(psycopg2.errors.InsufficientPrivilege):
                c.execute(write)
            c.execute("ROLLBACK TO attempt")
    database.rollback()
