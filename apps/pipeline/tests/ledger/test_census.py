import json
from pathlib import Path

import pytest

from pipeline.ledger.census import application_agrees, derive_claims, run_census, split_street, summary_markdown
from pipeline.ledger.corpus import load_fixture, load_inventory, load_streets
from pipeline.ledger.rules import block_claims, decision_blocks

ROOT = Path(__file__).resolve().parents[4]
FIXTURE = Path(__file__).resolve().parents[1] / "fixtures/ledger/pre_correction_corpus.json"
INVENTORY = ROOT / "research/data-integrity/2026-10-18/canonical-official-motion-inventory-v2.json"


@pytest.fixture(scope="module")
def report():
    return run_census(load_fixture(FIXTURE), load_streets(), today="2027-01-01")


def test_strandlund_adoption_is_unlinked_not_missing(report):
    """Bylaw 2074 was adopted on June 6, 2022 under minutes heading 12.14. Matter 1017 holds only the carried
    motion to consider adopting it (item 9.5, motion 8267), so the adoption is in the record but not on the matter."""
    assert [(r["instrument"], r["matter_id"], r["date"], r["where"], r["evidence"]) for r in report["unlinked_adoptions"]] == [
        ("Bylaw 2074", 1017, "2022-06-06", "minutes_only_no_motion_row", ["section:20857"])]
    assert report["unlinked_adoptions"][0]["status_says_adopted"] is False
    assert "adopt Bylaw No. 2074" in report["unlinked_adoptions"][0]["quote"]
    # The proposal is reported as guarded wording, with its own citation, and is never counted as the adoption.
    assert [(g["ref"], g["matter_ids"]) for g in report["guarded"]["carried_proposal_to_adopt"]] == [("motion:8267", [1017])]
    # The signed copy agrees with the minutes, so nothing about 2074 is missing evidence.
    assert report["summary"]["signed_bylaws"]["agrees"] == 1


def test_neighbouring_bylaws_in_the_same_section_are_not_given_to_the_matter(report):
    assert {r["instrument"] for r in report["unlinked_adoptions"]} == {"Bylaw 2074"}
    assert report["summary"]["adoptions_of_instruments_no_matter_names"] == 0  # 2068 and 2077 were read, not adopted


def test_millstream_adoption_stays_with_its_own_matter_and_the_earlier_proposal_is_only_a_lead(report):
    assert report["summary"]["adoptions_attached_to_their_matter"] == 1
    lead, = report["continuation_candidates"]["proposed"]
    assert (lead["matter_id"], lead["instrument"], lead["instrument_matter_id"], lead["first_decision"]) == (1857, "Bylaw 1748", 321, "2017-12-04")
    assert lead["site_match"] == "spelling_variant_single_official_type"
    # The later permits on the same lot are shown beside the lead and are not part of it.
    others = {m["matter_id"]: m["in_window"] for m in lead["same_site_matters"]}
    assert others == {321: True, 2493: False, 2512: False}
    assert not report["continuation_candidates"]["several_instruments_in_window"]


def test_controls_produce_no_lead(report):
    proposed = {lead["matter_id"] for lead in report["continuation_candidates"]["proposed"]}
    flagged = {r["matter_id"] for r in report["unlinked_adoptions"]}
    # WSPR 2020 budget (700): a real decision with no instrument. 3680 Trans-Canada (1825-1827): a permit, a
    # budget line and a later direction share a lot; the budget line is not the permit application.
    # Bellamy Close and Bellamy Road (810, 811) are different streets, so a shared number is not a site.
    assert not (proposed | flagged) & {700, 1825, 1826, 1827, 810, 811, 2493, 2512}


def test_address_pairs_follow_the_city_street_list(report):
    pairs = {(p["civic_number"], p["street_name"]): p for p in report["properties"]["suffix_pairs"]}
    lot = pairs[("2844", "millstream")]
    assert lot["street_list"] == "single_official_type" and lot["official_types"] == ["Road"]
    assert lot["proposed_alias"] == {"alias_property_ids": [943], "of_property_id": 680}
    assert lot["same_coordinates"] is True
    assert pairs[("", "millstream")]["proposed_alias"] == {"alias_property_ids": [3706], "of_property_id": 2172}
    bellamy = pairs[("100", "bellamy")]
    assert bellamy["street_list"] == "several_official_types" and bellamy["proposed_alias"] is None
    assert report["properties"]["multi_matter_properties"] == 2


def test_missing_evidence_is_reported_apart_from_unlinked(report):
    missing = report["missing_evidence"]
    assert [(r["instrument"], r["signed_adopted"]) for r in missing["signed_adoption_without_minutes_decision"]] == [("Bylaw 1999", "2019-03-04")]
    assert report["summary"]["signed_bylaws"]["copies_without_adoption_date"] == 1  # the undated 1748 copy proves nothing
    assert not missing["status_adopted_without_decision"]


def test_two_bylaws_decided_at_one_site_are_held_not_guessed():
    corpus = load_fixture(FIXTURE)
    corpus["matters"].append({"id": 322, "title": "BYLAW NO. 1750 (2844 Millstream Rd)", "identifier": "Bylaw 1750", "status": "Active",
                              "first_seen": "2018-01-15", "last_seen": "2018-01-15", "merged_into": None, "hidden": False})
    corpus["agenda_items"].append({"id": 2431, "meeting_id": 364, "matter_id": 322, "item_order": "9.e", "title": "BYLAW NO. 1750"})
    corpus["motions"].append({"id": 1551, "meeting_id": 364, "agenda_item_id": 2431, "result": "CARRIED", "disposition": None,
                              "text_content": "That Council give Bylaw No. 1750 First Reading."})
    corpus["property_links"].append({"property_id": 680, "matter_id": 322, "agenda_item_id": None, "hidden": False})
    found = run_census(corpus, load_streets(), today="2027-01-01")["continuation_candidates"]
    assert not found["proposed"]
    assert [(r["matter_id"], r["instruments"]) for r in found["several_instruments_in_window"]] == [(1857, ["Bylaw 1748", "Bylaw 1750"])]


def test_a_bylaw_two_live_matters_name_is_not_assigned_to_either():
    corpus = load_fixture(FIXTURE)
    corpus["matters"].append({"id": 1018, "title": "Strandlund Avenue road closure", "identifier": "Bylaw 2074", "status": "Active",
                              "first_seen": "2022-05-16", "last_seen": "2022-05-16", "merged_into": None, "hidden": False})
    found = run_census(corpus, load_streets(), today="2027-01-01")
    assert not found["unlinked_adoptions"]
    assert [(r["instrument"], r["matter_ids"]) for r in found["ambiguous_owner"]] == [("Bylaw 2074", [1017, 1018])]


def test_hidden_and_merged_matters_are_never_reported():
    corpus = load_fixture(FIXTURE)
    next(m for m in corpus["matters"] if m["id"] == 1017)["hidden"] = True
    next(m for m in corpus["matters"] if m["id"] == 1857)["merged_into"] = 321
    found = run_census(corpus, load_streets(), today="2027-01-01")
    assert not found["unlinked_adoptions"] and not found["continuation_candidates"]["proposed"]


def test_helpers():
    assert split_street("Millstream Avenue") == ("millstream", "Avenue")
    assert split_street("Trans-Canada Hwy") == ("trans-canada", "Highway")
    assert application_agrees("Application to Rezone 2844 Millstream Avenue", "Bylaw 1748")
    assert not application_agrees("2019 Capital Budget - 3680 Trans-Canada Highway", "TUP 19-0007")


def test_inventory_of_the_production_parser_is_read_almost_entirely():
    """4,660 formal decisions the production parser found in 344 official minutes (October 2026)."""
    corpus = load_inventory(INVENTORY)
    found = run_census(corpus, load_streets(), today="2027-01-01")
    totals = found["unattached_minutes"]["totals"]
    assert found["inputs"]["sections"] == 4660
    # Every source block holds one decision; the reader finds an operative body for all but a handful.
    assert totals["unattached_decisions"] >= 4640
    kinds = found["summary"]["claims_by_kind"]
    # 552 adoptions under the v2 rules: the 14 fewer than v1 are consents to another body's bylaw, adoption named
    # as a deadline, and agenda amendments, which v1 counted as adoptions (review of #143).
    assert 545 <= kinds["adopted/decided"] <= 556 and kinds["reading/decided"] >= 900 and kinds["issued/decided"] >= 100
    assert kinds["consent/decided"] >= 10
    assert found["summary"]["guarded"]["consent_to_another_body"] == kinds["consent/decided"] + kinds.get("consent", 0)
    # No bylaw under three digits and no parent of an amending bylaw is ever reported as decided.
    names = {n for r in found["unlinked_adoptions"] + found["ambiguous_owner"] for n in [r["instrument"]]}
    assert not {n for n in names if n.startswith("Bylaw ") and len(n.split()[1].split("-")[0]) < 3}
    assert "wrote_nothing" in found and found["model_calls"] == 0
    assert summary_markdown(found).startswith("# Record census")


def _with_section(text: str, *, section_id: int = 42150, meeting_id: int = 9001, day: str = "2015-09-08") -> dict:
    corpus = load_fixture(FIXTURE)
    corpus["meetings"].append({"id": meeting_id, "meeting_date": day, "title": "Regular Council", "type": "Regular Council"})
    corpus["sections"].append({"id": section_id, "meeting_id": meeting_id, "agenda_item_id": None, "section_text": text})
    return corpus


def test_a_heading_that_contradicts_the_motion_is_a_conflict_and_never_an_adoption():
    """Review of #143, section 42150: FIRST READING printed over a carried motion to adopt Bylaw 1596."""
    shared = json.loads((ROOT / "shared/fixtures/legislative-decisions.json").read_text())
    corpus = _with_section(shared["records"][0]["text"])
    corpus["matters"].append({"id": 1596, "title": "BYLAW NO. 1596", "identifier": "Bylaw 1596", "status": "Active",
                              "first_seen": "2015-09-08", "last_seen": "2015-09-08", "merged_into": None, "hidden": False})
    found = run_census(corpus, load_streets(), today="2027-01-01")
    conflict, = found["record_conflicts"]["heading_disagrees_with_motion"]
    assert (conflict["ref"], conflict["instruments"], conflict["kind"], conflict["matter_ids"]) == ("section:42150", ["Bylaw 1596"], "adopted", [1596])
    assert conflict["conflict"] == "the heading over this motion says FIRST READING"
    assert "Bylaw 1596" not in {r["instrument"] for r in found["unlinked_adoptions"]}
    assert found["summary"]["record_conflicts"] == {"heading_disagrees_with_motion": 1, "adopted_at_more_than_one_meeting": 0}
    assert "| Record conflicts: heading disagrees with motion / bylaw adopted at more than one meeting | 1 / 0 |" in summary_markdown(found)


def test_one_bylaw_adopted_at_two_meetings_is_reported_for_review():
    corpus = _with_section("MOVED BY: COUNCILLOR WADE\nSECONDED: COUNCILLOR SEATON\n\nThat Council adopt Bylaw No. 2074.\n\nCARRIED.",
                           section_id=9902, meeting_id=9002, day="2022-07-04")
    found = run_census(corpus, load_streets(), today="2027-01-01")
    twice, = found["record_conflicts"]["adopted_at_more_than_one_meeting"]
    assert twice["instrument"] == "Bylaw 2074" and [a["date"] for a in twice["adoptions"]] == ["2022-06-06", "2022-07-04"]
    assert all(r["adopted_at_other_meetings"] for r in found["unlinked_adoptions"] if r["instrument"] == "Bylaw 2074")


def test_consent_and_adoption_named_as_a_deadline_are_not_unlinked_adoptions():
    """Review of #143: 14 of production's 109 'unlinked adoptions' were wording like this (motions 3146, 2547, 4189)."""
    corpus = load_fixture(FIXTURE)
    item = corpus["agenda_items"][0]
    for bylaw in ("4719", "2143", "2028"):
        corpus["matters"].append({"id": int(bylaw), "title": f"Bylaw No. {bylaw}", "identifier": f"Bylaw {bylaw}", "status": "Active",
                                  "first_seen": "2024-01-01", "last_seen": "2024-01-01", "merged_into": None, "hidden": False})
    texts = {
        3146: 'THAT Council consent to the Capital Regional District Board adopting Bylaw No. 4719, "Traffic Safety Commission Establishment Bylaw No. 1, 1990, Amendment Bylaw No. 5, 2025".',
        2547: "THAT Council approve the Mantle Heights DCC Agreement No. CON24-0019 and authorize the Mayor and CAO, or Corporate Officer, to execute the agreement after adoption of Bylaw No. 2143, 2024.",
        4189: "That Council require that all invasive species be removed from the lands within one year of adoption of Bylaw No. 2028.",
    }
    for motion_id, text in texts.items():
        corpus["motions"].append({"id": motion_id, "meeting_id": item["meeting_id"], "agenda_item_id": item["id"], "result": "CARRIED",
                                  "disposition": None, "text_content": text})
    found = run_census(corpus, load_streets(), today="2027-01-01")
    assert {r["instrument"] for r in found["unlinked_adoptions"]} == {"Bylaw 2074"}
    assert not found["ambiguous_owner"] and found["summary"]["adoptions_of_instruments_no_matter_names"] == 0
    assert [(g["ref"], g["instruments"]) for g in found["guarded"]["consent_to_another_body"]] == [("motion:3146", ["Bylaw 4719"])]


def _october_2015() -> dict:
    """Section 42150 as stored, and the motion rows for the same two steps (7188, 7189), with a later clean adoption.

    The section text and the motion wording are the record's; the item ids, the 2016 meeting and its date are made up."""
    shared = json.loads((ROOT / "shared/fixtures/legislative-decisions.json").read_text())
    corpus = _with_section(next(r["text"] for r in shared["records"] if r["name"].startswith("Section 42150")), day="2015-10-19")
    corpus["meetings"].append({"id": 9100, "meeting_date": "2016-01-18", "title": "Regular Council", "type": "Regular Council"})
    for number, motion_id in (("1596", 7188), ("1597", 7189)):
        matter_id = int(number)
        corpus["matters"].append({"id": matter_id, "title": f"Bylaw No. {number}", "identifier": f"Bylaw {number}", "status": "Adopted",
                                  "first_seen": "2015-10-19", "last_seen": "2016-01-18", "merged_into": None, "hidden": False})
        corpus["agenda_items"] += [
            {"id": motion_id + 10000, "meeting_id": 9001, "matter_id": matter_id, "item_order": "9", "title": f"Bylaw No. {number} (FIRST READING)"},
            {"id": motion_id + 20000, "meeting_id": 9100, "matter_id": matter_id, "item_order": "9", "title": f"Bylaw No. {number} (ADOPTION)"}]
        corpus["motions"] += [
            {"id": motion_id, "meeting_id": 9001, "agenda_item_id": motion_id + 10000, "result": "CARRIED", "disposition": None,
             "text_content": f"That Council adopt Bylaw No. {number}."},
            {"id": motion_id + 500, "meeting_id": 9100, "agenda_item_id": motion_id + 20000, "result": "CARRIED", "disposition": None,
             "text_content": f"That Council adopt Bylaw No. {number}."}]
    return corpus


def test_section_42150_and_its_motion_rows_are_conflicts_and_the_later_adoption_stands():
    """The v2 census reported Bylaws 1596 and 1597 as adopted on October 19, 2015 beside their real 2016 adoptions:
    the reader found no motion in the Markdown minutes (**Carried.**), and the motion rows were never checked."""
    found = run_census(_october_2015(), load_streets(), today="2027-01-01")
    conflicts = found["record_conflicts"]["heading_disagrees_with_motion"]
    assert sorted((c["ref"], c["instruments"][0], c["date"]) for c in conflicts) == [
        ("motion:7188", "Bylaw 1596", "2015-10-19"), ("motion:7189", "Bylaw 1597", "2015-10-19"),
        ("section:42150", "Bylaw 1596", "2015-10-19"), ("section:42150", "Bylaw 1597", "2015-10-19")]
    assert all(c["conflict"] == "the heading over this motion says FIRST READING" and c["decided_cleanly_on"] == ["2016-01-18"] for c in conflicts)
    # The 2015 date is nowhere an adoption; the 2016 adoption is the only one, filed under its matter.
    adoptions = found["unlinked_adoptions"] + found["ambiguous_owner"] + found["review_sample"]["attached_adoptions"]
    assert sorted((r["instrument"], r["date"]) for r in adoptions if r["instrument"] in ("Bylaw 1596", "Bylaw 1597")) == [
        ("Bylaw 1596", "2016-01-18"), ("Bylaw 1597", "2016-01-18")]
    assert not found["record_conflicts"]["adopted_at_more_than_one_meeting"]
    assert not [m for m in found["missing_evidence"]["status_adopted_without_decision"] if m["matter_id"] in (1596, 1597)]


def test_a_motion_row_with_a_plain_title_takes_the_conflict_of_the_same_step_in_the_minutes():
    corpus = _october_2015()
    for item in corpus["agenda_items"]:
        item["title"] = item["title"].replace(" (FIRST READING)", "")
    found = run_census(corpus, load_streets(), today="2027-01-01")
    by_ref = {c["ref"]: c["conflict"] for c in found["record_conflicts"]["heading_disagrees_with_motion"]}
    assert by_ref["motion:7188"] == "the heading over this motion says FIRST READING (section:42150, the same step at the same meeting)"
    assert by_ref["section:42150"] == "the heading over this motion says FIRST READING"
    assert {r["date"] for r in found["review_sample"]["attached_adoptions"] if r["instrument"] == "Bylaw 1596"} == {"2016-01-18"}


def test_two_clean_adoption_dates_stay_unsettled_on_every_row():
    """Without a heading to contradict either, both dates are reported and neither is called the adoption date."""
    corpus = _october_2015()
    corpus["sections"] = [s for s in corpus["sections"] if s["id"] != 42150]
    for item in corpus["agenda_items"]:
        item["title"] = item["title"].replace(" (FIRST READING)", "")
        if item["id"] in (17188, 27188):
            item["matter_id"] = None  # filed under no matter, so the adoption is unlinked
    found = run_census(corpus, load_streets(), today="2027-01-01")
    twice = {t["instrument"]: [a["date"] for a in t["adoptions"]] for t in found["record_conflicts"]["adopted_at_more_than_one_meeting"]}
    assert twice["Bylaw 1596"] == ["2015-10-19", "2016-01-18"]
    rows = [r for r in found["unlinked_adoptions"] if r["instrument"] == "Bylaw 1596"]
    assert len(rows) == 2 and all(r["adopted_at_other_meetings"] for r in rows)
    assert found["summary"]["unlinked_adoptions_with_another_adoption_date"] == 2


def test_stage_headings_over_the_inventory_conflict_only_where_the_minutes_do():
    """Every motion in the parser's inventory, read under the heading printed over it in the official minutes.

    The inventory keeps the text after each outcome, which is the heading over the next motion. Of the adoption and
    reading claims that sit under a printed stage, the only conflicts are three from May 2, 2016, where "(ADOPTION)"
    is printed over carried motions that give Bylaws 1628, 1629 and 1630 first reading. A scan that joins
    "ANDADOPTION" (Bylaw 2058) and a heading for another bylaw (2138 over the motion on 2139) are not conflicts."""
    motions = json.loads(INVENTORY.read_text())["canonical_motions"]
    by_source: dict[str, list[dict]] = {}
    for motion in motions:
        by_source.setdefault(motion["source_sha256"], []).append(motion)
    under_a_stage, conflicts, other_bylaw = 0, [], []
    for rows in by_source.values():
        heading = ""
        for motion in sorted(rows, key=lambda m: m["source_order"]):
            blocks = [b for b in decision_blocks(heading + "\n" + motion["source_block"]) if b["body"]]
            heading = motion.get("after_outcome") or ""
            if not blocks or not blocks[0]["heading"]:
                continue
            for claim in block_claims(blocks[0]):
                if claim["kind"] not in ("adopted", "reading"):
                    continue
                under_a_stage += 1
                if claim["conflict"]:
                    conflicts.append((motion["meeting_id"], claim["instruments"], claim["kind"], claim["conflict"]))
                named = blocks[0]["heading"]["bylaws"]
                if named and not set(named) & set(claim["instruments"]):
                    other_bylaw.append((motion["meeting_id"], named, claim["instruments"], claim["decided"]))
    assert under_a_stage == 1149
    assert conflicts == [(97, [f"Bylaw {n}"], "reading", "the heading over this motion says ADOPTION") for n in (1628, 1629, 1630)]
    # Seven motions sit under a heading that names only another bylaw: lost text, or a misprinted number. The rule
    # cannot tell which, so it reads the motion as printed and does not call the pair a conflict.
    assert sorted((meeting, heading, motion) for meeting, heading, motion, _ in other_bylaw) == [
        (53, ["Bylaw 1682"], ["Bylaw 1672"]), (118, ["Bylaw 1591"], ["Bylaw 1625"]), (120, ["Bylaw 1784"], ["Bylaw 1794"]),
        (133, ["Bylaw 1876"], ["Bylaw 1848"]), (138, ["Bylaw 1580"], ["Bylaw 1664"]), (253, ["Bylaw 2138"], ["Bylaw 2139"]),
        (345, ["Bylaw 1885"], ["Bylaw 1855"])]
    assert all(decided for *_, decided in other_bylaw)


def test_headings_that_name_another_bylaw_are_listed_for_review_and_nothing_is_moved():
    """The inventory's minutes joined whole, so each heading sits over its motion. Seven adoptions or readings
    sit under a heading for another bylaw. They are listed with what the numbering shows; none is reassigned."""
    found = run_census(load_inventory(INVENTORY, whole_minutes=True), load_streets(), today="2027-01-01")
    rows = {row["meeting_id"]: row for row in found["headings_naming_another_bylaw"]}
    assert {m: (r["heading_names"], r["motion_names"], r["assessment"]) for m, r in rows.items()} == {
        # The next heading skips a letter or a number: a heading and a motion are missing in between.
        118: (["Bylaw 1591"], ["Bylaw 1625"], "possible_text_loss"),
        138: (["Bylaw 1580"], ["Bylaw 1664"], "possible_text_loss"),
        253: (["Bylaw 2138"], ["Bylaw 2139"], "possible_text_loss"),
        # The next heading follows directly: the motion is under its own heading and prints another number.
        120: (["Bylaw 1784"], ["Bylaw 1794"], "heading_and_motion_adjacent"),
        133: (["Bylaw 1876"], ["Bylaw 1848"], "heading_and_motion_adjacent"),
        345: (["Bylaw 1885"], ["Bylaw 1855"], "heading_and_motion_adjacent"),
        # The last bylaw of the section: nothing after it to compare.
        53: (["Bylaw 1682"], ["Bylaw 1672"], "undetermined"),
    }
    april = rows[120]
    assert april["heading"] == ('11. BYLAWS a) BYLAW NO. 1784 "Langford Official Community Plan Bylaw,Amendment No. 28, (734 Latoria Rd), 2019". (ADOPTION) '
                                "MOVED BY: COUNCILLOR SEATON SECONDED: COUNCILLOR SZPAK")
    assert april["motion"] == "That Council adopt Bylaw No. 1794." and april["result"] == "CARRIED" and april["heading_stage"] == "ADOPTION"
    assert april["next_heading"].startswith("b) BYLAW NO. 1785") and april["heading_source"] == "minutes_heading"
    assert rows[253]["sequence"] == {"heading": ("number", 12, 3), "next_heading": ("number", 12, 5), "next_follows_directly": False}
    # No signed copy corroborates either side: the inventory has none.
    assert found["summary"]["headings_naming_another_bylaw"] == {
        "total": 7, "possible_text_loss": 3, "heading_and_motion_adjacent": 3, "undetermined": 1, "signed_copy_corroborates_one_side": 0}
    assert all(r["signed_copy_corroborates_one_side"] is None for r in rows.values())
    # Each motion is still read as a decision on the number it prints, and is not a conflict.
    assert all(r["read_by_the_census_as"] == {"instruments": r["motion_names"], "decided": True, "conflict": None} for r in rows.values())
    # The real conflicts are a separate list: the same bylaw under two stages on May 2, 2016.
    assert [(c["instruments"], c["conflict"]) for c in found["record_conflicts"]["heading_disagrees_with_motion"]] == [
        ([f"Bylaw {n}"], "the heading over this motion says ADOPTION") for n in (1628, 1629, 1630)]


def test_a_signed_copy_corroborates_one_side_and_moves_nothing():
    """Synthetic, in the layout of April 1, 2019. Where the bylaw copy of one number prints the step on the meeting's
    date and no copy prints it for the other, the list says which side the copy corroborates. That is a lead: the
    decision is not moved, nothing is a conflict, and nothing is said against the other number."""
    minutes = ('11. BYLAWS\n\na) BYLAW NO. 1784\n"Langford Official Community Plan Bylaw, Amendment No. 28, (734 Latoria Rd), 2019". (ADOPTION)\n\n'
               "MOVED BY: COUNCILLOR SZPAK\nSECONDED: COUNCILLOR WADE\n\nThat Council adopt Bylaw No. 1794.\n\nCARRIED.\n\n"
               'b) BYLAW NO. 1785\n"Langford Zoning Bylaw, Amendment No. 537, (734 Latoria Rd), 2019". (ADOPTION)\n\n'
               "MOVED BY: COUNCILLOR SZPAK\nSECONDED: COUNCILLOR WADE\n\nThat Council adopt Bylaw No. 1785.\n\nCARRIED.")
    corpus = {
        "municipality_id": 1,
        "meetings": [{"id": 120, "meeting_date": "2019-04-01", "title": "Regular Council"}, {"id": 133, "meeting_date": "2019-11-18", "title": "Regular Council"}],
        "agenda_items": [{"id": 900, "meeting_id": 133, "matter_id": None,
                          "title": 'BYLAW NO. 1876 "City of Langford Development Procedures, Amendment Bylaw No. 20, Bylaw No. 1876, 2019" (FIRST, SECOND AND THIRD READINGS)'}],
        # Motion 1385 as stored: its item's title names Bylaw 1876 and the motion Bylaw 1848.
        "motions": [{"id": 1385, "meeting_id": 133, "agenda_item_id": 900, "result": "CARRIED",
                     "text_content": "That Council give Bylaw No. 1848 first, second and third readings."}],
        "sections": [{"id": 5, "document_id": 1, "meeting_id": 120, "agenda_item_id": None, "section_text": minutes}],
        "matters": [{"id": 70, "title": "OCP amendment, 734 Latoria Rd", "identifier": "Bylaw 1784", "status": "Active"},
                    {"id": 71, "title": "Another bylaw", "identifier": "Bylaw 1794", "status": "Active"}],
        "bylaws": [{"id": 1, "bylaw_number": "1784", "full_text": "READ A FIRST TIME this 4th day of February, 2019. ADOPTED this 1st day of April, 2019."},
                   {"id": 2, "bylaw_number": "1794", "full_text": "READ A FIRST TIME this 6th day of May, 2019."}],
    }
    found = run_census(corpus, load_streets(), today="2027-01-01")
    minutes_row, item_row = found["headings_naming_another_bylaw"]
    assert (minutes_row["ref"], minutes_row["date"], minutes_row["assessment"], minutes_row["signed_copy_corroborates_one_side"]) == ("section:5", "2019-04-01", "heading_and_motion_adjacent", "heading")
    assert minutes_row["heading_bylaws_in_the_record"] == [{"instrument": "Bylaw 1784", "matter_ids": [70], "signed_copy_in_corpus": True, "signed_copy_dates": {"first": "2019-02-04", "adopted": "2019-04-01"},
                                                            "signed_copy_prints_this_step_on_this_date": True, "same_step_decided_elsewhere_at_this_meeting": [],
                                                            "same_step_decided_at_other_meetings": []}]
    assert minutes_row["motion_bylaws_in_the_record"][0]["signed_copy_prints_this_step_on_this_date"] is False
    # An agenda item's title has no numbering to compare, and no copy speaks for either number.
    assert (item_row["ref"], item_row["date"], item_row["heading_source"], item_row["assessment"], item_row["signed_copy_corroborates_one_side"]) == (
        "motion:1385", "2019-11-18", "agenda_item_title", "undetermined", None)
    assert item_row["heading_names"] == ["Bylaw 1876"] and item_row["motion_names"] == ["Bylaw 1848"]
    # The adoption stays where the motion's words put it. Bylaw 1784's matter gains nothing; 1794's adoption is
    # reported as before, with the signed copy's disagreement shown in its own list.
    assert [(r["instrument"], r["matter_id"]) for r in found["unlinked_adoptions"]] == [("Bylaw 1794", 71)]
    assert found["summary"]["signed_bylaws"]["signed_without_decision"] == 1  # Bylaw 1784: signed that day, no decision read for it
    assert found["summary"]["record_conflicts"]["heading_disagrees_with_motion"] == 0
    # Bylaw 1785, whose heading and motion agree, is not listed.
    assert len(found["headings_naming_another_bylaw"]) == 2

    def corroborates(bylaws):
        return run_census({**corpus, "bylaws": bylaws}, load_streets(), today="2027-01-01")["headings_naming_another_bylaw"][0]["signed_copy_corroborates_one_side"]

    first, adopted = "READ A FIRST TIME this 4th day of February, 2019.", " ADOPTED this 1st day of April, 2019."
    # The other way round: the signed copy of the motion's number prints the adoption that day.
    assert corroborates([{"id": 1, "bylaw_number": "1784", "full_text": first}, {"id": 2, "bylaw_number": "1794", "full_text": first + adopted}]) == "motion"
    # Both copies print an adoption that day, or neither does: neither side is corroborated over the other.
    assert corroborates([{"id": 1, "bylaw_number": "1784", "full_text": first + adopted}, {"id": 2, "bylaw_number": "1794", "full_text": first + adopted}]) is None
    assert corroborates([{"id": 1, "bylaw_number": "1784", "full_text": first}, {"id": 2, "bylaw_number": "1794", "full_text": first}]) is None


def test_a_motion_repeated_under_another_bylaws_heading_is_listed_and_proves_nothing_for_that_bylaw():
    """June 15, 2015, section 42125, from the production census review. 9(e) "Bylaw No. 1561 (Adoption)" and 9(l)
    "Bylaw No. 1576, 2207 Millstream Rd (First Reading)" both sit over "That Council adopt Bylaw No. 1561. Carried.",
    and motions 7170 and 7171 are both filed under the item for Bylaw 1561 (ADOPTION). Rules v3 called all four
    records a conflict. The headings, motions and motion ids are the record's; the ids of the meeting, item and
    matters are made up, and the minutes layout is the shared fixture's."""
    shared = json.loads((ROOT / "shared/fixtures/legislative-decisions.json").read_text())
    corpus = {
        "municipality_id": 1,
        "meetings": [{"id": 820, "meeting_date": "2015-06-15", "title": "Regular Council"}],
        "agenda_items": [{"id": 500, "meeting_id": 820, "matter_id": 1561, "title": 'e) Bylaw No. 1561 "Langford Zoning Bylaw, Amendment No. 421, 2015". (ADOPTION)'}],
        "motions": [{"id": motion_id, "meeting_id": 820, "agenda_item_id": 500, "result": "CARRIED", "text_content": "That Council adopt Bylaw No. 1561."}
                    for motion_id in (7170, 7171)],
        "sections": [{"id": 42125, "document_id": 1, "meeting_id": 820, "agenda_item_id": None,
                      "section_text": next(r["text"] for r in shared["records"] if r["name"].startswith("Section 42125"))}],
        "matters": [{"id": 1561, "title": "Bylaw No. 1561", "identifier": "Bylaw 1561", "status": "Adopted"},
                    {"id": 1576, "title": "Rezoning of 2207 Millstream Rd", "identifier": "Bylaw 1576", "status": "Active"}],
        "bylaws": [],
    }
    found = run_census(corpus, load_streets(), today="2027-01-01")
    # One row in the review list: the heading for Bylaw 1576 over the motion on Bylaw 1561. 9(e) is not listed.
    (row,) = found["headings_naming_another_bylaw"]
    assert (row["ref"], row["date"], row["heading_names"], row["heading_stage"], row["motion_names"], row["motion"], row["result"]) == (
        "section:42125", "2015-06-15", ["Bylaw 1576"], "FIRST READING", ["Bylaw 1561"], "That Council adopt Bylaw No. 1561.", "CARRIED")
    assert row["heading"].startswith("### l) Bylaw No. 1576") and "(2207 Millstream Rd)" in row["heading"]
    # The last bylaw of the section: the lettering cannot say whether text was lost, and there is no signed copy.
    assert (row["assessment"], row["signed_copy_corroborates_one_side"], row["next_heading"]) == ("undetermined", None, None)
    # What a person needs to see: the motion's number was already adopted that night under its own heading.
    assert row["motion_bylaws_in_the_record"][0]["same_step_decided_elsewhere_at_this_meeting"] == ["motion:7170", "motion:7171", "section:42125"]
    assert row["heading_bylaws_in_the_record"] == [{"instrument": "Bylaw 1576", "matter_ids": [1576], "signed_copy_in_corpus": False, "signed_copy_dates": None,
                                                    "signed_copy_prints_this_step_on_this_date": False,
                                                    "same_step_decided_elsewhere_at_this_meeting": [], "same_step_decided_at_other_meetings": []}]
    # Not a conflict, and nothing is reassigned: the motion is still read as the number it prints.
    assert row["read_by_the_census_as"] == {"instruments": ["Bylaw 1561"], "decided": True, "conflict": None}
    assert found["summary"]["record_conflicts"] == {"heading_disagrees_with_motion": 0, "adopted_at_more_than_one_meeting": 0}
    # Bylaw 1561 stays adopted on June 15, 2015, filed under its matter by motions 7170 and 7171.
    assert not found["unlinked_adoptions"] and not found["ambiguous_owner"]
    assert {(r["instrument"], r["date"], r["matter_id"]) for r in found["review_sample"]["attached_adoptions"]} == {("Bylaw 1561", "2015-06-15", 1561)}
    # No step of any kind is read for Bylaw 1576: not the heading's first reading, not the motion's adoption.
    assert not [c for c in derive_claims(corpus) if "Bylaw 1576" in c["instruments"]]


def test_a_motion_filed_under_another_bylaws_item_is_a_lead_and_its_signed_copy_is_no_evidence_against_the_other():
    """July 18, 2022, from the production census review. Agenda item 3235 (13.2, the stormwater Bylaw 2022) holds no
    motion. Item 3236 (13.3, Bylaw 2025 amending Bylaw 2021) holds both motion 8283, which rescinds and re-reads
    Bylaw 2022, and motion 8288, which gives Bylaw 2025 three readings. Both carried that night. The corpus has a
    signed copy of Bylaw 2022 and none of Bylaw 2025. The ids, the filing and which bylaw each motion is on are the
    review's; the titles, the motions' wording, the matter ids and the copy's text are made up."""
    corpus = {
        "municipality_id": 1,
        "meetings": [{"id": 700, "meeting_date": "2022-07-18", "title": "Regular Council"}],
        "agenda_items": [
            {"id": 3235, "meeting_id": 700, "matter_id": 2022, "title": 'BYLAW NO. 2022 "Stormwater Utility Bylaw No. 2022, 2022" (FIRST, SECOND AND THIRD READINGS)'},
            {"id": 3236, "meeting_id": 700, "matter_id": 2025,
             "title": 'BYLAW NO. 2025 "Road Regulation Bylaw No. 2021, Amendment No. 1, Bylaw No. 2025, 2022" (FIRST, SECOND AND THIRD READINGS)'}],
        "motions": [
            {"id": 8283, "meeting_id": 700, "agenda_item_id": 3236, "result": "CARRIED",
             "text_content": "That Council rescind first, second and third readings of Bylaw No. 2022; AND THAT Council give Bylaw No. 2022 first, second and third readings as amended."},
            {"id": 8288, "meeting_id": 700, "agenda_item_id": 3236, "result": "CARRIED",
             "text_content": "That Council give Bylaw No. 2025 first, second and third readings."}],
        "sections": [],
        "matters": [{"id": 2022, "title": "Stormwater Utility Bylaw", "identifier": "Bylaw 2022", "status": "Active"},
                    {"id": 2025, "title": "Road Regulation Bylaw amendment", "identifier": "Bylaw 2025", "status": "Active"}],
        "bylaws": [{"id": 1, "bylaw_number": "2022", "full_text": "READ A FIRST TIME this 18th day of July, 2022. READ A SECOND TIME this 18th day of July, 2022. "
                                                                  "READ A THIRD TIME this 18th day of July, 2022."}],
    }
    found = run_census(corpus, load_streets(), today="2027-01-01")
    # One row: motion 8283 under the title for Bylaw 2025. Motion 8288, whose title and motion agree, is not listed.
    (row,) = found["headings_naming_another_bylaw"]
    assert (row["ref"], row["date"], row["agenda_item_id"], row["heading_source"], row["heading_names"], row["motion_names"], row["assessment"]) == (
        "motion:8283", "2022-07-18", 3236, "agenda_item_title", ["Bylaw 2025"], ["Bylaw 2022"], "undetermined")
    # The signed copy of Bylaw 2022 prints these readings on this date: corroboration of the motion's side only.
    assert row["signed_copy_corroborates_one_side"] == "motion"
    assert "signed_copy_supports" not in row and "signed_copy_settles" not in found["summary"]["headings_naming_another_bylaw"]
    assert found["summary"]["headings_naming_another_bylaw"] == {"total": 1, "undetermined": 1, "signed_copy_corroborates_one_side": 1}
    motion_side, heading_side = row["motion_bylaws_in_the_record"][0], row["heading_bylaws_in_the_record"][0]
    assert (motion_side["signed_copy_in_corpus"], motion_side["signed_copy_prints_this_step_on_this_date"]) == (True, True)
    # Nothing against Bylaw 2025: it has no copy here, and its own readings carried at this meeting under its own title.
    assert (heading_side["instrument"], heading_side["signed_copy_in_corpus"], heading_side["signed_copy_dates"]) == ("Bylaw 2025", False, None)
    assert heading_side["same_step_decided_elsewhere_at_this_meeting"] == ["motion:8288"]
    # A lead only: both motions are still decisions on the number each prints, and neither is a conflict.
    assert row["read_by_the_census_as"] == {"instruments": ["Bylaw 2022"], "decided": True, "conflict": None}
    assert found["summary"]["record_conflicts"] == {"heading_disagrees_with_motion": 0, "adopted_at_more_than_one_meeting": 0}
    readings = {(c["ref"], tuple(c["instruments"])): c["decided"] for c in derive_claims(corpus) if c["kind"] == "reading"}
    assert readings == {("motion:8283", ("Bylaw 2022",)): True, ("motion:8288", ("Bylaw 2025",)): True}
    assert "a signed copy corroborates one side (a lead, not a settlement) | 0 / 0 / 1 / 1 |" in summary_markdown(found)

