import json
from pathlib import Path

import pytest

from pipeline.ledger.census import application_agrees, run_census, split_street, summary_markdown
from pipeline.ledger.corpus import load_fixture, load_inventory, load_streets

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
    assert kinds["adopted/decided"] >= 560 and kinds["reading/decided"] >= 900 and kinds["issued/decided"] >= 100
    assert "wrote_nothing" in found and found["model_calls"] == 0
    assert summary_markdown(found).startswith("# Record census")
