"""The stored ledger on the production tables plus the record-ledger migration, applied unchanged.

Needs LEDGER_TEST_DATABASE_URL (see ledger_pg.py); skipped without it.
"""
import psycopg2
import pytest

from ledger_pg import FIXTURE, LEDGER_MIGRATION, production_database, seed  # noqa: F401  (production_database is a fixture)
from pipeline.ledger import store
from pipeline.ledger.corpus import load_database, load_fixture, load_streets


@pytest.fixture
def database(production_database):
    with production_database.cursor() as cursor:
        cursor.execute(LEDGER_MIGRATION.read_text())
    production_database.commit()
    return production_database


def rebuilt(database, meetings, bylaws=False):
    corpus = load_database(database, 1)
    with database.cursor() as cursor:
        plan = store.plan_rebuild(cursor, corpus, meeting_ids=meetings, bylaws=bylaws)
        store.apply_rebuild(cursor, plan)
    database.commit()
    return plan


def proposals(database):
    """What the census proposes from the committed record, read on a connection of its own as the CLI does."""
    reader = psycopg2.connect(database.dsn)
    try:
        return store.desired_candidates(load_database(reader, 1), load_streets(), today="2027-01-01")
    finally:
        reader.close()


def accept(database, cursor, candidate_id, by="editor@example.test"):
    """Accept as a reviewer does: with the premise they read on the candidate, against what the record says now."""
    cursor.execute("SELECT premise_hash FROM record_link_candidates WHERE id = %s", (candidate_id,))
    seen = cursor.fetchone()[0][:12]
    return store.decide_candidate(cursor, candidate_id, accept=True, by=by, premise=seen, proposals=proposals(database))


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


def _state(database, where):
    with database.cursor() as c:
        c.execute(f"SELECT ref, is_current, event_date::text FROM record_claims_current WHERE {where} ORDER BY ref, kind")
        return c.fetchall()


def test_a_corrected_meeting_date_turns_the_claim_off_and_a_rebuild_replaces_it(database):
    """The stored date is a copy. A meeting re-dated after the claim was derived must not leave the old date in use."""
    seed(database, load_fixture(FIXTURE))
    rebuilt(database, [152])
    assert _state(database, "motion_id = 1595") == [("motion:1595", True, "2018-02-19")]
    with database.cursor() as c:
        c.execute("UPDATE meetings SET meeting_date = '2018-02-20' WHERE id = 152")
    database.commit()
    assert _state(database, "motion_id = 1595") == [("motion:1595", False, "2018-02-19")]
    with database.cursor() as c:
        c.execute("SELECT count(*) FROM matter_record_claims WHERE matter_id = 321 AND meeting_id = 152")
        assert c.fetchone()[0] == 0  # nothing dated by the old copy is offered, from the motion or the minutes
    plan = rebuilt(database, [152])
    assert plan["delete"] and len(plan["delete"]) == len(plan["insert"]) and plan["unchanged"] == 0
    assert _state(database, "motion_id = 1595") == [("motion:1595", True, "2018-02-20")]


def test_an_edit_that_keeps_the_same_bylaw_and_step_is_still_replaced_by_a_rebuild(database):
    seed(database, load_fixture(FIXTURE))
    rebuilt(database, [152])
    with database.cursor() as c:
        c.execute("UPDATE motions SET text_content = 'That Council adopt Bylaw No. 1748 as amended.' WHERE id = 1595")
    database.commit()
    assert [r[1] for r in _state(database, "motion_id = 1595")] == [False]
    plan = rebuilt(database, [152])
    assert len(plan["delete"]) == 1 and len(plan["insert"]) == 1
    with database.cursor() as c:
        c.execute("SELECT is_current, quote FROM record_claims_current WHERE motion_id = 1595")
        assert c.fetchall() == [(True, "That Council adopt Bylaw No. 1748 as amended.")]


def test_a_renumbered_bylaw_copy_turns_its_signed_dates_off_and_a_rebuild_moves_them(database):
    seed(database, load_fixture(FIXTURE))
    rebuilt(database, [], bylaws=True)
    def signed(matter):
        with database.cursor() as c:
            c.execute("SELECT kind FROM matter_record_claims WHERE matter_id = %s AND ref = 'bylaw:41' ORDER BY kind", (matter,))
            return [r[0] for r in c.fetchall()]
    assert signed(1017) == ["signed_adoption", "signed_reading"]
    with database.cursor() as c:
        c.execute("UPDATE bylaws SET bylaw_number = '2075' WHERE id = 41")
    database.commit()
    # The copy is no longer Bylaw 2074's: its dates stop counting for the matter at once, before any rebuild.
    assert signed(1017) == []
    assert {r[1] for r in _state(database, "bylaw_id = 41")} == {False}
    plan = rebuilt(database, [], bylaws=True)
    assert len(plan["delete"]) == 2 and len(plan["insert"]) == 2
    with database.cursor() as c:
        c.execute("SELECT DISTINCT i.instrument FROM record_claim_instruments i JOIN record_claims c ON c.id = i.claim_id WHERE c.bylaw_id = 41")
        assert c.fetchall() == [("Bylaw 2075",)]
    assert signed(1017) == []


def test_a_matter_whose_bylaw_number_is_corrected_stops_showing_the_old_bylaws_decisions_at_once(database):
    seed(database, load_fixture(FIXTURE))
    rebuilt(database, [193, 248])
    def shown(matter=1017):
        with database.cursor() as c:
            c.execute("SELECT count(*) FROM matter_record_claims WHERE matter_id = %s", (matter,))
            return c.fetchone()[0]
    assert shown() == 4
    with database.cursor() as c:
        c.execute("UPDATE matters SET identifier = 'Bylaw 2075', title = 'Road Closure Bylaw No. 2075' WHERE id = 1017")
    database.commit()
    assert shown() == 0  # before any rebuild
    plan = rebuilt(database, [193, 248])
    assert [(m, i) for m, i, *_ in plan["link_delete"]] == [(1017, "Bylaw 2074")] and [(m, i) for m, i, *_ in plan["link_insert"]] == [(1017, "Bylaw 2075")]
    assert shown() == 0
    with database.cursor() as c:
        c.execute("UPDATE matters SET identifier = 'Bylaw 2074', title = 'Road Closure Bylaw No. 2074' WHERE id = 1017")
    database.commit()
    rebuilt(database, [193, 248])
    assert shown() == 4
    # A matter hidden after the rebuild has no page, and shows nothing.
    with database.cursor() as c:
        c.execute("""UPDATE matters SET meta = coalesce(meta, '{}'::jsonb) || '{"hidden": true}'::jsonb WHERE id = 1017""")
    database.commit()
    assert shown() == 0


def _october_2015(plain_titles=False):
    """Section 42150 as stored and motion rows 7188/7189, with a later clean adoption (its meeting and date made up)."""
    import json
    from ledger_pg import ROOT
    shared = json.loads((ROOT / "shared/fixtures/legislative-decisions.json").read_text())
    corpus = load_fixture(FIXTURE)
    corpus["meetings"] += [{"id": 9001, "meeting_date": "2015-10-19", "title": "Regular Council"},
                           {"id": 9100, "meeting_date": "2016-01-18", "title": "Regular Council"}]
    corpus["sections"].append({"id": 42150, "meeting_id": 9001, "agenda_item_id": None, "document_id": 9150,
                               "section_text": next(r["text"] for r in shared["records"] if r["name"].startswith("Section 42150"))})
    corpus["matters"].append({"id": 1596, "title": "Bylaw No. 1596", "identifier": "Bylaw 1596", "status": "Adopted",
                              "first_seen": "2015-10-19", "last_seen": "2016-01-18", "merged_into": None, "hidden": False})
    corpus["agenda_items"] += [
        {"id": 17188, "meeting_id": 9001, "matter_id": 1596, "item_order": "9", "title": "BYLAWS" if plain_titles else "j) Bylaw No. 1596 (FIRST READING)"},
        {"id": 27188, "meeting_id": 9100, "matter_id": 1596, "item_order": "9", "title": "BYLAWS" if plain_titles else "j) Bylaw No. 1596 (ADOPTION)"}]
    corpus["motions"] += [
        {"id": 7188, "meeting_id": 9001, "agenda_item_id": 17188, "result": "CARRIED", "disposition": None, "text_content": "That Council adopt Bylaw No. 1596."},
        {"id": 7688, "meeting_id": 9100, "agenda_item_id": 27188, "result": "CARRIED", "disposition": None, "text_content": "That Council adopt Bylaw No. 1596."}]
    return corpus


def _adoptions(database, matter=1596):
    with database.cursor() as c:
        c.execute("SELECT ref, event_date::text, decided, conflict, other_adoption_dates::text[] FROM matter_record_claims "
                  "WHERE matter_id = %s AND kind = 'adopted' ORDER BY event_date, ref", (matter,))
        return c.fetchall()


def test_october_2015_is_stored_as_a_conflict_and_the_2016_adoption_as_the_only_decision(database):
    seed(database, _october_2015())
    rebuilt(database, [9001, 9100])
    heading = "the heading over this motion says FIRST READING"
    assert _adoptions(database) == [
        ("motion:7188", "2015-10-19", False, heading, []),
        ("section:42150", "2015-10-19", False, heading, []),
        ("motion:7688", "2016-01-18", True, None, []),
    ]


def test_a_motion_row_with_a_plain_title_reads_as_contested_while_the_minutes_contradict_the_same_step(database):
    seed(database, _october_2015(plain_titles=True))
    rebuilt(database, [9001, 9100])
    heading = "the heading over this motion says FIRST READING"
    assert _adoptions(database) == [
        ("motion:7188", "2015-10-19", False, heading + " (section:42150, the same step at the same meeting)", []),
        ("section:42150", "2015-10-19", False, heading, []),
        ("motion:7688", "2016-01-18", True, None, []),
    ]
    # Computed on read from the minutes as they are now: when the section goes, so does the contest, and what is
    # left is two clean dates that neither row settles.
    with database.cursor() as c:
        c.execute("DELETE FROM document_sections WHERE id = 42150")
    database.commit()
    assert _adoptions(database) == [
        ("motion:7188", "2015-10-19", True, None, ["2016-01-18"]),
        ("motion:7688", "2016-01-18", True, None, ["2015-10-19"]),
    ]
    # A title that gains the stage turns the stored claim off until it is derived again.
    with database.cursor() as c:
        c.execute("UPDATE agenda_items SET title = 'j) Bylaw No. 1596 (FIRST READING)' WHERE id = 17188")
    database.commit()
    assert _adoptions(database) == [("motion:7688", "2016-01-18", True, None, [])]
    rebuilt(database, [9001])
    assert _adoptions(database) == [("motion:7188", "2015-10-19", False, heading, []), ("motion:7688", "2016-01-18", True, None, [])]


def test_a_pending_candidate_the_census_no_longer_proposes_is_withdrawn_and_a_decided_one_is_left_alone(database):
    seed(database, load_fixture(FIXTURE))
    rebuilt(database, [62, 364, 152, 500])
    propose = lambda: store.desired_candidates(load_database(database, 1), load_streets(), today="2027-01-01")
    with database.cursor() as c:
        store.apply_candidates(c, propose(), 1)
        c.execute("SELECT id FROM record_link_candidates WHERE kind = 'property_alias' AND property_id = 3706")
        street = c.fetchone()[0]
        accept(database, c, street)
        # The 2844 Millstream correction is made by hand, and matter 1857 is given its own file number.
        c.execute("""UPDATE properties SET meta = '{"merged_into": 680}'::jsonb, hidden = true WHERE id = 943""")
        c.execute("UPDATE matters SET identifier = 'Z17-0042' WHERE id = 1857")
    database.commit()
    rows = propose()
    assert [(r["kind"], r["property_id"]) for r in rows] == [("property_alias", 3706)]  # only the one already accepted
    with database.cursor() as c:
        assert store.apply_candidates(c, rows, 1) == {"added": 0, "withdrawn": 2, "restored": 0, "refreshed": 0, "set_aside": 0}
        c.execute("SELECT kind, coalesce(property_id, matter_id), status, journal->-1->>'status', journal->-1->>'by' FROM record_link_candidates ORDER BY kind, 2")
        assert c.fetchall() == [
            ("matter_instrument", 1857, "withdrawn", "withdrawn", "census"),
            ("property_alias", 943, "withdrawn", "withdrawn", "census"),
            ("property_alias", 3706, "accepted", "accepted", "editor@example.test"),  # an editor's decision is never withdrawn
        ]
        c.execute("SELECT id FROM record_link_candidates WHERE matter_id = 1857")
        with pytest.raises(ValueError, match="withdrawn"):
            accept(database, c, c.fetchone()[0])
        assert store.apply_candidates(c, rows, 1)["withdrawn"] == 0
        # The correction is taken back: the lead is proposed again, and is pending again with its history kept.
        c.execute("UPDATE matters SET identifier = NULL WHERE id = 1857")
    database.commit()
    again = propose()
    with database.cursor() as c:
        assert store.apply_candidates(c, again, 1) == {"added": 0, "withdrawn": 0, "restored": 1, "refreshed": 0, "set_aside": 0}
        c.execute("SELECT status, jsonb_array_length(journal) FROM record_link_candidates WHERE matter_id = 1857")
        assert c.fetchone() == ("pending", 2)
    database.commit()


def test_a_pending_candidates_evidence_follows_the_record(database):
    seed(database, load_fixture(FIXTURE))
    rebuilt(database, [62, 364, 152, 500])
    propose = lambda: store.desired_candidates(load_database(database, 1), load_streets(), today="2027-01-01")
    with database.cursor() as c:
        store.apply_candidates(c, propose(), 1)
        c.execute("UPDATE matters SET last_seen = '2017-11-28' WHERE id = 1857")
    database.commit()
    with database.cursor() as c:
        assert store.apply_candidates(c, propose(), 1) == {"added": 0, "withdrawn": 0, "restored": 0, "refreshed": 1, "set_aside": 0}
        c.execute("SELECT evidence->>'last_seen', status FROM record_link_candidates WHERE matter_id = 1857")
        assert c.fetchone() == ("2017-11-28", "pending")
    database.commit()


def test_candidates_are_reviewable_reversible_and_never_move_decisions(database):
    fixture = load_fixture(FIXTURE)
    seed(database, fixture)
    rebuilt(database, [62, 364, 152, 500])
    rows = store.desired_candidates(load_database(database, 1), load_streets(), today="2027-01-01")
    with database.cursor() as c:
        assert store.apply_candidates(c, rows, 1) == {"added": 3, "withdrawn": 0, "restored": 0, "refreshed": 0, "set_aside": 0}
        assert store.apply_candidates(c, rows, 1) == {"added": 0, "withdrawn": 0, "restored": 0, "refreshed": 0, "set_aside": 0}  # proposing again changes nothing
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
        accept(database, c, link[0])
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
        assert store.apply_candidates(c, rows, 1)["added"] == 0  # a rejected lead is not proposed again
        c.execute("SELECT status FROM record_link_candidates WHERE id = %s", (link[0],))
        assert c.fetchone()[0] == "rejected"
    database.commit()


def test_nothing_is_exposed_to_public_roles(database):
    with database.cursor() as c:
        for relation in ("record_claims", "record_claim_instruments", "record_link_candidates", "matter_instruments",
                         "record_claims_current", "record_claims_read", "matter_instruments_current", "matter_record_claims"):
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
