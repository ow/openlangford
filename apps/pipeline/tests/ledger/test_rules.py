import json
from pathlib import Path

import pytest

from pipeline.ledger.rules import atomic_claims, block_claims, decision_blocks, instruments, signed_dates, text_hash, tidy

SHARED = json.loads((Path(__file__).resolve().parents[4] / "shared/fixtures/legislative-decisions.json").read_text())


@pytest.mark.parametrize("case", SHARED["claims"], ids=lambda c: c["name"])
def test_shared_claims(case):
    claims = atomic_claims(case["text"], case["result"])
    assert len(claims) == len(case["expect"]), claims
    for claim, expected in zip(claims, case["expect"]):
        for key, value in expected.items():
            assert claim[key] == value, (key, claim)
        # Every claim cites words that are in the motion, at the offsets it reports.
        assert tidy(case["text"])[claim["start"]:claim["end"]].strip(" ,") == claim["quote"].strip(" ,")


@pytest.mark.parametrize("case", SHARED["blocks"], ids=lambda c: c["name"])
def test_shared_blocks(case):
    blocks = decision_blocks(case["text"])
    assert [{"body": b["body"], "result": b["result"]} for b in blocks] == case["expect"]
    for block in blocks:
        if block["body"]:
            assert case["text"][block["start"]:].startswith(block["body"])


@pytest.mark.parametrize("case", SHARED["records"], ids=lambda c: c["name"])
def test_shared_records_check_each_motion_against_its_heading(case):
    claims = [claim for block in decision_blocks(case["text"]) if block["body"] for claim in block_claims(block)]
    assert len(claims) == len(case["expect"]), claims
    for claim, expected in zip(claims, case["expect"]):
        for key, value in expected.items():
            assert claim[key] == value, (key, claim)


def test_strandlund_adoption_is_found_inside_a_section_holding_several_bylaws():
    section = SHARED["blocks"][0]["text"]
    decided = [(claim["kind"], claim["instruments"]) for block in decision_blocks(section)
               for claim in atomic_claims(block["body"], block["result"]) if claim["decided"]]
    assert ("adopted", ["Bylaw 2074"]) in decided
    # Neighbouring bylaws in the same section keep their own steps; 2077 was read, not adopted.
    assert ("reading", ["Bylaw 2077"]) in decided
    assert not any(kind == "adopted" and names != ["Bylaw 2074"] for kind, names in decided)


def test_instruments_leave_out_parents_series_numbers_and_other_titles_numbers():
    crd = 'Bylaw No. 4719, "Traffic Safety Commission Establishment Bylaw No. 1, 1990, Amendment Bylaw No. 5, 2025"'
    assert instruments(crd) == ["Bylaw 4719"]
    assert instruments("Fees and Charges Bylaw No. 113, 1995 Amendment #16, Bylaw No. 2123, 2024") == ["Bylaw 2123"]
    assert instruments("Omnibus Bylaw No. 68 — New Residential Zones Bylaw No. 2274, 2026") == ["Bylaw 2274"]
    # No number of its own yet: the parent is not the thing being drafted.
    assert instruments("direct staff to draft Amendment No. 4 to Bylaw 1175") == []


def test_instruments_keep_order_and_drop_city_wide_bylaws():
    text = "Zoning Bylaw No. 300, Amendment No. 514, Bylaw No. 1748 (2844 Millstream Rd), file Z17-0042"
    assert instruments(text) == ["Bylaw 1748", "Z 17-0042"]


def test_signed_dates_are_iso_and_need_a_legible_adoption_line():
    text = "READ A FIRST, SECOND AND THIRD TIME this 16th day of May, 2022. ADOPTED this 6th day of June, 2022."
    assert signed_dates(text) == {"first": "2022-05-16", "second": "2022-05-16", "third": "2022-05-16", "adopted": "2022-06-06"}
    assert "adopted" not in signed_dates("READ A FIRST TIME this 2nd day of May, 2016. ADOPTED this ___ day of ___")


def test_text_hash_is_postgres_md5():
    assert text_hash("abc") == "900150983cd24fb0d6963f7d28e17f72"  # select md5('abc')


def test_a_motion_row_is_read_under_its_agenda_items_title():
    """Motions 7188 and 7189: carried rows whose text adopts, under item titles ending (FIRST READING)."""
    from pipeline.ledger.rules import motion_claims
    claim, = motion_claims("That Council adopt Bylaw No. 1596.", "CARRIED", 'j) Bylaw No. 1596 "Langford Zoning Bylaw, Amendment No. 439, (734 Latoria Rd), 2015". (FIRST READING)')
    assert (claim["kind"], claim["decided"], claim["conflict"]) == ("adopted", False, "the heading over this motion says FIRST READING")
    for title in ("j) Bylaw No. 1596 (ADOPTION)", "BYLAWS", None, "Bylaw No. 1596 (Third Reading and Adoption)"):
        claim, = motion_claims("That Council adopt Bylaw No. 1596.", "CARRIED", title)
        assert claim["decided"] and claim["conflict"] is None
    claim, = motion_claims("That Council give Bylaw No. 1596 first reading.", "CARRIED", "Bylaw No. 1596 (FIRST READING)")
    assert claim["decided"] and claim["conflict"] is None
