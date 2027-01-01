"""The stored ledger on the production tables plus the record-ledger migration, applied unchanged.

Needs LEDGER_TEST_DATABASE_URL (see ledger_pg.py); skipped without it.
"""
import pytest

from ledger_pg import FIXTURE, MIGRATIONS, production_database, seed  # noqa: F401  (production_database is a fixture)
from pipeline.ledger import store
from pipeline.ledger.corpus import load_database, load_fixture, load_streets


@pytest.fixture
def database(production_database):
    with production_database.cursor() as cursor:
        cursor.execute((MIGRATIONS / "20270101020000_record_ledger.sql").read_text())
    production_database.commit()
    return production_database


def rebuilt(database, meetings, bylaws=False):
    corpus = load_database(database, 1)
    with database.cursor() as cursor:
        plan = store.plan_rebuild(cursor, corpus, meeting_ids=meetings, bylaws=bylaws)
        store.apply_rebuild(cursor, plan)
    database.commit()
    return plan


def test_rebuild_is_scoped_idempotent_and_keeps_proposed_carried_and_signed_dates_apart(database):
    seed(database, load_fixture(FIXTURE))
    plan = rebuilt(database, [248, 193], bylaws=True)
    assert plan["scope"] == {"meeting_ids": [193, 248], "bylaws": True}
    with database.cursor() as c:
        c.execute("SELECT ref, kind, proposes, date_kind, event_date::text, decided, filed_under_matter, quote FROM matter_record_claims "
                  "WHERE matter_id = 1017 ORDER BY event_date, ref, kind")
        rows = c.fetchall()
    assert [r[:7] for r in rows] == [
        ("bylaw:41", "signed_reading", None, "signed", "2022-05-16", False, False),
        ("motion:8100", "proposed", "reading", "proposed", "2022-05-16", False, True),
        ("motion:8101", "reading", None, "carried", "2022-05-16", True, True),
        ("bylaw:41", "signed_adoption", None, "signed", "2022-06-06", True, False),
        ("motion:8267", "proposed", "adopted", "proposed", "2022-06-06", False, True),
        # The adoption: carried, cited to the unattached minutes section, and not filed under the matter.
        ("section:20857", "adopted", None, "carried", "2022-06-06", True, False),
    ]
    assert rows[-1][7] == "THAT Council adopt Bylaw No. 2074."
    with database.cursor() as c:
        # Only the meetings named were derived; Bylaw 1748's meetings were not touched.
        c.execute("SELECT count(*) FROM record_claims WHERE meeting_id NOT IN (193, 248)")
        assert c.fetchone()[0] == 0
        # Neighbouring bylaws in section 20857 have claims, and none is linked to matter 1017.
        c.execute("SELECT count(*) FROM record_claim_instruments WHERE instrument IN ('Bylaw 2068', 'Bylaw 2077')")
        assert c.fetchone()[0] == 2
    again = rebuilt(database, [248, 193], bylaws=True)
    assert not again["insert"] and not again["delete"] and not again["link_insert"] and again["unchanged"] == len(plan["insert"])


def test_a_consent_and_a_contradicted_heading_are_stored_as_what_they_are_and_never_as_adoptions(database):
    """Review of #143: motion 3146 consents to CRD Bylaw 4719; section 42150 prints FIRST READING over a motion to adopt 1596."""
    import json
    from ledger_pg import ROOT
    shared = json.loads((ROOT / "shared/fixtures/legislative-decisions.json").read_text())
    corpus = load_fixture(FIXTURE)
    corpus["meetings"].append({"id": 9001, "meeting_date": "2015-09-08", "title": "Regular Council"})
    corpus["sections"].append({"id": 42150, "meeting_id": 9001, "agenda_item_id": None, "document_id": 9150,
                               "section_text": shared["records"][0]["text"]})
    item = corpus["agenda_items"][0]
    corpus["motions"].append({"id": 3146, "meeting_id": 9001, "agenda_item_id": item["id"], "result": "CARRIED", "disposition": None,
                              "text_content": next(c["text"] for c in shared["claims"] if "CRD Bylaw 4719" in c["name"])})
    for number in ("1596", "4719"):
        corpus["matters"].append({"id": int(number), "title": f"Bylaw No. {number}", "identifier": f"Bylaw {number}", "status": "Active",
                                  "first_seen": "2015-09-08", "last_seen": "2015-09-08", "merged_into": None, "hidden": False})
    seed(database, corpus)
    rebuilt(database, [9001])
    with database.cursor() as c:
        c.execute("SELECT matter_id, ref, kind, decided, conflict FROM matter_record_claims WHERE matter_id IN (1596, 4719) ORDER BY matter_id")
        assert c.fetchall() == [
            (1596, "section:42150", "adopted", False, "the heading over this motion says FIRST READING"),
            (4719, "motion:3146", "consent", True, None),
        ]
        # Nothing about either bylaw reads as a decided adoption, and the numbers inside the CRD title are not instruments.
        c.execute("SELECT count(*) FROM matter_record_claims WHERE matter_id IN (1596, 4719) AND kind = 'adopted' AND decided")
        assert c.fetchone()[0] == 0
        c.execute("SELECT count(*) FROM record_claim_instruments WHERE instrument IN ('Bylaw 1', 'Bylaw 5')")
        assert c.fetchone()[0] == 0
        # The database itself refuses a conflicted claim marked decided.
        with pytest.raises(Exception, match="record_claims_conflict_is_not_decided"):
            c.execute("UPDATE record_claims SET decided = true WHERE conflict IS NOT NULL")
    database.rollback()


def test_a_claim_turns_off_when_its_source_text_changes_and_back_on_after_a_rebuild(database):
    seed(database, load_fixture(FIXTURE))
    rebuilt(database, [152])
    def current():
        with database.cursor() as c:
            c.execute("SELECT is_current FROM record_claims_current WHERE motion_id = 1595")
            return [r[0] for r in c.fetchall()]
    assert current() == [True]
    with database.cursor() as c:
        c.execute("UPDATE motions SET text_content = 'That Council adopt Bylaw No. 1749.' WHERE id = 1595")
    database.commit()
    assert current() == [False]
    with database.cursor() as c:
        c.execute("SELECT count(*) FROM matter_record_claims WHERE matter_id = 321 AND ref = 'motion:1595'")
        assert c.fetchone()[0] == 0  # a stale claim is not offered as evidence
    plan = rebuilt(database, [152])
    assert len(plan["delete"]) == 1 and len(plan["insert"]) == 1
    assert current() == [True]


def test_candidates_are_reviewable_reversible_and_never_move_decisions(database):
    fixture = load_fixture(FIXTURE)
    seed(database, fixture)
    rebuilt(database, [62, 364, 152, 500])
    rows = store.desired_candidates(load_database(database, 1), load_streets(), today="2027-01-01")
    with database.cursor() as c:
        assert store.apply_candidates(c, rows) == 3
        assert store.apply_candidates(c, rows) == 0  # proposing again adds nothing
        c.execute("SELECT id, kind, property_id, alias_of_property_id, matter_id, instrument, status FROM record_link_candidates ORDER BY kind, property_id")
        found = c.fetchall()
    link = next(r for r in found if r[1] == "matter_instrument")
    assert [r[1:] for r in found] == [
        ("matter_instrument", None, None, 1857, "Bylaw 1748", "pending"),
        ("property_alias", 943, 680, None, None, "pending"),
        ("property_alias", 3706, 2172, None, None, "pending"),
    ]

    def claims_for(matter):
        with database.cursor() as c:
            c.execute("SELECT ref, kind FROM matter_record_claims WHERE matter_id = %s ORDER BY event_date, ref", (matter,))
            return c.fetchall()
    before = {"items": None, "links": None}
    with database.cursor() as c:
        c.execute("SELECT id, matter_id FROM agenda_items ORDER BY id")
        before["items"] = c.fetchall()
        c.execute("SELECT property_id, matter_id FROM property_links ORDER BY id")
        before["links"] = c.fetchall()
    assert claims_for(1857) == []  # a pending lead gives the matter nothing
    with database.cursor() as c:
        store.decide_candidate(c, link[0], accept=True, by="editor@example.test")
    database.commit()
    assert claims_for(1857) == [("motion:1500", "reading"), ("motion:1550", "reading"), ("motion:1595", "adopted"), ("section:11626", "adopted")]
    with database.cursor() as c:
        # Still evidence filed under another matter: nothing was moved, merged or relinked.
        c.execute("SELECT bool_or(filed_under_matter) FROM matter_record_claims WHERE matter_id = 1857")
        assert c.fetchone()[0] is False
        c.execute("SELECT id, matter_id FROM agenda_items ORDER BY id")
        assert c.fetchall() == before["items"]
        c.execute("SELECT property_id, matter_id FROM property_links ORDER BY id")
        assert c.fetchall() == before["links"]
        c.execute("SELECT merged_into FROM matters WHERE id IN (1857, 321)")
        assert c.fetchall() == [(None,), (None,)]
        # The unrelated permits on the same lot never reach the matter.
        c.execute("SELECT count(*) FROM matter_instruments WHERE matter_id = 1857 AND instrument <> 'Bylaw 1748'")
        assert c.fetchone()[0] == 0
        with pytest.raises(ValueError):
            store.decide_candidate(c, link[0], accept=False, by="editor@example.test")
    # A rebuild keeps the editor's link; reverting removes exactly what acceptance added.
    rebuilt(database, [152])
    assert len(claims_for(1857)) == 4
    with database.cursor() as c:
        assert store.revert_candidate(c, link[0], by="editor@example.test")["changed"] == [{"table": "matter_instruments", "deleted": [[1857, "Bylaw 1748"]]}]
        c.execute("SELECT status, jsonb_array_length(journal), journal->0->>'status', journal->1->>'status' FROM record_link_candidates WHERE id = %s", (link[0],))
        assert c.fetchone() == ("pending", 2, "accepted", "reverted")
    database.commit()
    assert claims_for(1857) == []
    with database.cursor() as c:
        store.decide_candidate(c, link[0], accept=False, by="editor@example.test")
        assert store.apply_candidates(c, rows) == 0  # a rejected lead is not proposed again
    database.commit()


def test_nothing_is_exposed_to_public_roles(database):
    with database.cursor() as c:
        for relation in ("record_claims", "record_claim_instruments", "record_link_candidates", "matter_instruments",
                         "record_claims_current", "matter_record_claims"):
            for role in ("anon", "authenticated"):
                c.execute("SELECT has_table_privilege(%s, %s, 'SELECT')", (role, "public." + relation))
                assert c.fetchone()[0] is False, (role, relation)
        c.execute("SELECT count(*) FROM pg_class WHERE relname IN ('record_claims', 'record_claim_instruments', 'record_link_candidates', 'matter_instruments') AND relrowsecurity")
        assert c.fetchone()[0] == 4


def test_writing_needs_both_the_flag_and_apply(monkeypatch, capsys):
    class Args:
        apply = False
    assert store._may_write(Args()) is False
    Args.apply = True
    monkeypatch.delenv(store.WRITE_FLAG, raising=False)
    with pytest.raises(SystemExit):
        store._may_write(Args())
    monkeypatch.setenv(store.WRITE_FLAG, "1")
    assert store._may_write(Args()) is True
