"""A no-model census of how decisions in the record line up with matters, signed bylaws and properties.

Pure functions over plain rows, so the same code reads a production snapshot, a fixture or the
parser inventory. It never writes and never assigns a decision to a matter: a shared address is
reported as a lead, and only an exact instrument a single visible matter names counts as its own.

Three outcomes are kept apart:
  unlinked adoption   the record holds a carried adoption of a matter's own bylaw, but no motion
                      filed under that matter records it
  missing evidence    something the site or a signed bylaw asserts that no decision was found for
  guarded             wording a careless reader would take for adoption (a carried motion to
                      "consider adopting", a conditional or defeated adoption, consent to another
                      body's bylaw) that was not counted
  record conflict     the record disagrees with itself (a FIRST READING heading over a carried motion
                      to adopt, or one bylaw adopted at two meetings); neither side is taken as proof
  heading names       the heading or item title over a motion names only another bylaw. Text may have
  another bylaw       been lost between them, or the minutes may misprint a number. Listed for a
                      person to read; nothing is reassigned and the motion is still read as printed
"""
from __future__ import annotations

import json
import random
import re
from collections import Counter, defaultdict
from datetime import date

from pipeline.ingestion.matter_matching import matter_identifiers
from pipeline.ingestion.properties import TYPES
from pipeline.ledger.rules import RULE_VERSION, block_claims, decision_blocks, heading_stage, motion_claims, signed_dates, tidy

CENSUS_VERSION = "record-census-v5"
CONTINUATION_MONTHS = 24
STALLED_MONTHS = 12


def _day(value) -> str | None:
    return str(value)[:10] if value else None


def _months_between(earlier: str, later: str) -> int:
    a, b = date.fromisoformat(earlier), date.fromisoformat(later)
    return (b.year - a.year) * 12 + (b.month - a.month) - (1 if b.day < a.day else 0)


def _short(text: str | None, limit: int = 300) -> str:
    text = tidy(text)
    return text if len(text) <= limit else text[:limit - 1] + "…"


def visible(matter: dict) -> bool:
    return not matter.get("merged_into") and not matter.get("hidden")


# The letter or number a bylaw's heading is printed under: "a) BYLAW NO. 1784", "12.3 BYLAW NO. 2138", "### j) Bylaw No. 1596".
_ITEM_MARKER = re.compile(r"(?:^|\s)(?:#+\s*)?(?:([a-z])\)|(\d{1,2})\.(\d{1,2}))\s+BYLAWS?\s+NO", re.I)
_PAGE_BREAK = re.compile(r"\bPage\s+\d+\s+of\s+\d+\b", re.I)


def _markers(text: str) -> list[tuple]:
    return [("letter", m.group(1).lower()) if m.group(1) else ("number", int(m.group(2)), int(m.group(3)))
            for m in _ITEM_MARKER.finditer(text or "")]


def _follows(first: tuple, second: tuple) -> bool | None:
    """Whether `second` is the very next heading after `first`. None when the two cannot be compared."""
    if first[0] != second[0]:
        return None
    if first[0] == "letter":
        return ord(second[1]) - ord(first[1]) == 1
    return first[1] == second[1] and second[2] - first[2] == 1


def _other_heading(claim: dict, heading: dict | None, heading_text: str, where: str, after: str | None) -> dict | None:
    """What to show a person when the heading over a step names only other bylaws. None when it names this one."""
    named = (heading or {}).get("bylaws") or []
    if claim["kind"] not in ("adopted", "reading") or not named or set(named) & set(claim["instruments"]):
        return None
    sequence = None
    if after is not None:
        here, following = _markers(heading_text), _markers(after)
        if here and following:
            sequence = {"heading": here[-1], "next_heading": following[0], "next_follows_directly": _follows(here[-1], following[0])}
    # The heading is the end of what precedes the motion, so a long passage is cut at its start.
    printed = tidy(heading_text).lstrip(" .")
    return {"source": where, "heading": printed if len(printed) <= 500 else "…" + printed[-499:], "heading_bylaws": named, "heading_stage": heading["label"],
            "next_heading": _short(after.lstrip(" .\n\t"), 240) or None if after else None, "sequence": sequence,
            "page_break_between_heading_and_motion": bool(_PAGE_BREAK.search(heading_text or "") or _PAGE_BREAK.search(claim["quote"]))}


def derive_claims(corpus: dict) -> list[dict]:
    """Every atomic claim in the corpus's motions and minutes, each with the record it quotes."""
    dates = {m["id"]: _day(m["meeting_date"]) for m in corpus.get("meetings", [])}
    titles = {i["id"]: i.get("title") for i in corpus.get("agenda_items", [])}
    claims: list[dict] = []
    for motion in corpus.get("motions", []):
        # Read under its agenda item's title, which prints the stage ("(FIRST READING)") the motion's words leave out.
        title = titles.get(motion.get("agenda_item_id"))
        for claim in motion_claims(motion.get("text_content"), motion.get("result"), title):
            claims.append({**claim, "ref": f"motion:{motion['id']}", "motion_id": motion["id"], "section_id": None,
                           "meeting_id": motion["meeting_id"], "date": dates.get(motion["meeting_id"]),
                           "agenda_item_id": motion.get("agenda_item_id"),
                           "other_heading": _other_heading(claim, heading_stage(title or ""), title or "", "agenda_item_title", None)})
    for section in corpus.get("sections", []):
        text = section.get("section_text") or ""
        blocks = decision_blocks(text)
        floor = 0
        for index, block in enumerate(blocks):
            before, floor = text[floor:block["start"]], block["end"]
            if not block["body"]:
                continue
            # What the minutes print after this motion, up to the next one: the next heading, if one follows.
            after = text[block["end"]:blocks[index + 1]["start"]] if index + 1 < len(blocks) else text[block["end"]:]
            # Read under the heading the minutes print over the motion: a heading that contradicts it is a conflict.
            for claim in block_claims(block):
                claims.append({**claim, "ref": f"section:{section['id']}", "motion_id": None, "section_id": section["id"],
                               "meeting_id": section["meeting_id"], "date": dates.get(section["meeting_id"]),
                               "agenda_item_id": section.get("agenda_item_id"), "block_start": block["start"],
                               "other_heading": _other_heading(claim, block.get("heading"), before, "minutes_heading", after)})
    return spread_conflicts(claims)


def spread_conflicts(claims: list[dict]) -> list[dict]:
    """One step recorded twice at a meeting (a motion row and the minutes) is one decision.

    When a heading contradicts either record of it, neither is proof: the other record of the same step on the same
    bylaw at the same meeting carries the conflict too. A clean decision at another meeting is never touched."""
    contested: dict[tuple, dict] = {}
    for claim in claims:
        if claim.get("conflict"):
            for name in claim["instruments"]:
                contested.setdefault((claim["meeting_id"], claim["kind"], name), claim)
    for claim in claims:
        if claim.get("conflict"):
            continue
        source = next((contested[key] for name in claim["instruments"]
                       if (key := (claim["meeting_id"], claim["kind"], name)) in contested), None)
        if source:
            claim["conflict"] = f'{source["conflict"]} ({source["ref"]}, the same step at the same meeting)'
            claim["decided"] = False
    return claims


def matter_instrument_index(matters: list[dict]) -> dict[str, list[int]]:
    """Instrument -> the visible matters that name it in their identifier (or, failing that, title)."""
    index: dict[str, list[int]] = defaultdict(list)
    for matter in matters:
        if visible(matter):
            for name in sorted(matter_identifiers(matter)):
                index[name].append(matter["id"])
    return index


def _signature(claim: dict) -> tuple:
    return (claim["meeting_id"], claim["kind"], tuple(claim["instruments"]), tuple(claim["stages"]))


def reconcile_adoptions(corpus: dict, claims: list[dict]) -> dict:
    matters = {m["id"]: m for m in corpus.get("matters", [])}
    items = {i["id"]: i for i in corpus.get("agenda_items", [])}
    owners = matter_instrument_index(list(matters.values()))
    events: dict[tuple, list[dict]] = defaultdict(list)
    for claim in claims:
        if claim["kind"] == "adopted" and claim["decided"]:
            for name in claim["instruments"]:
                events[(name, claim["meeting_id"])].append(claim)
    out = {"attached": [], "unlinked": [], "ambiguous_owner": [], "no_matter": []}
    meetings_of: dict[str, set] = defaultdict(set)
    for name, meeting_id in events:
        meetings_of[name].add(meeting_id)
    for (name, meeting_id), evidence in sorted(events.items(), key=lambda e: (str(e[1][0]["date"]), e[0][0])):
        record = {"instrument": name, "meeting_id": meeting_id, "date": evidence[0]["date"],
                  "evidence": sorted({c["ref"] for c in evidence}), "quote": _short(evidence[0]["quote"]),
                  # A bylaw is adopted once. A second meeting that also adopts it means one of the two is misread.
                  "adopted_at_other_meetings": sorted(meetings_of[name] - {meeting_id})}
        claimed = owners.get(name, [])
        if not claimed:
            out["no_matter"].append(record)
            continue
        if len(claimed) > 1:
            # Two live matters name the same bylaw: which one the decision belongs to is an editor's call.
            out["ambiguous_owner"].append({**record, "matter_ids": claimed})
            continue
        matter = matters[claimed[0]]
        filed = [c for c in evidence if c["motion_id"] and (items.get(c["agenda_item_id"]) or {}).get("matter_id") == matter["id"]]
        record.update(matter_id=matter["id"], matter_title=matter.get("title"), matter_status=matter.get("status"),
                      status_says_adopted=(matter.get("status") or "").strip().lower() == "adopted")
        if filed:
            out["attached"].append(record)
            continue
        elsewhere = [c for c in evidence if c["motion_id"]]
        if elsewhere:
            item = items.get(elsewhere[0]["agenda_item_id"]) or {}
            record.update(where="motion_filed_under_another_item", agenda_item_id=item.get("id"),
                          filed_under_matter_id=item.get("matter_id"), filed_item_title=_short(item.get("title"), 140))
        else:
            attached_to = next((c["agenda_item_id"] for c in evidence if c["agenda_item_id"]), None)
            record.update(where="minutes_only_no_motion_row", section_attached_to_item=attached_to)
        out["unlinked"].append(record)
    return out


def guarded(claims: list[dict], owners: dict[str, list[int]]) -> dict:
    """Adoption-like wording that was deliberately not counted, so a reviewer can sample it."""
    out = {"carried_proposal_to_adopt": [], "conditional_adoption": [], "defeated_adoption": [], "consent_to_another_body": []}
    for claim in claims:
        base = {"ref": claim["ref"], "date": claim["date"], "instruments": claim["instruments"], "quote": _short(claim["quote"]),
                "matter_ids": sorted({m for name in claim["instruments"] for m in owners.get(name, [])})}
        if claim["kind"] == "proposed" and claim["proposes"] == "adopted" and claim["result"] in ("CARRIED", "CARRIED UNANIMOUSLY"):
            out["carried_proposal_to_adopt"].append(base)
        elif claim["kind"] == "adopted" and claim["conditional"]:
            out["conditional_adoption"].append(base)
        elif claim["kind"] == "adopted" and claim["defeated"]:
            out["defeated_adoption"].append(base)
        elif claim["kind"] == "consent":
            out["consent_to_another_body"].append(base)
    return out


def record_conflicts(claims: list[dict], owners: dict[str, list[int]]) -> dict:
    """Places where the record disagrees with itself. Neither side is counted as a decision anywhere in the census."""
    headings = []
    adopted: dict[str, dict[int, dict]] = defaultdict(dict)
    clean: dict[tuple, set] = defaultdict(set)
    for claim in claims:
        if claim["decided"] and claim["date"]:
            for name in claim["instruments"]:
                clean[(claim["kind"], name)].add(claim["date"])
    for claim in claims:
        if claim.get("conflict"):
            headings.append({"ref": claim["ref"], "date": claim["date"], "instruments": claim["instruments"], "kind": claim["kind"],
                             "result": claim["result"], "conflict": claim["conflict"], "quote": _short(claim["quote"]),
                             # The same step recorded cleanly at another meeting. It stands; this date does not.
                             "decided_cleanly_on": sorted({d for name in claim["instruments"] for d in clean[(claim["kind"], name)]}),
                             "matter_ids": sorted({m for name in claim["instruments"] for m in owners.get(name, [])})})
        if claim["kind"] == "adopted" and claim["decided"]:
            for name in claim["instruments"]:
                adopted[name].setdefault(claim["meeting_id"], claim)
    twice = [{"instrument": name, "matter_ids": owners.get(name, []),
              "adoptions": [{"meeting_id": m, "date": c["date"], "ref": c["ref"], "quote": _short(c["quote"], 160)}
                            for m, c in sorted(by_meeting.items(), key=lambda e: str(e[1]["date"]))]}
             for name, by_meeting in sorted(adopted.items()) if len(by_meeting) > 1]
    return {"heading_disagrees_with_motion": headings, "adopted_at_more_than_one_meeting": twice}


def headings_naming_another_bylaw(corpus: dict, claims: list[dict], owners: dict[str, list[int]]) -> list[dict]:
    """Adoptions and readings whose heading, or agenda item title, names only a different bylaw. For a person to read.

    Nothing here moves a decision: the census still reads each motion as the bylaw its own words print. Each row
    gives the heading and the motion as printed, and what the record shows about both numbers, and says which of
    three things the text supports:

      possible_text_loss        the next heading skips a letter or number, so a motion and a heading are missing
                                between this heading and this motion; the motion probably belongs to the missing item
      heading_and_motion_adjacent  the next heading follows this one directly, so the motion sits under its own
                                heading and the two print different numbers; one of them is probably a misprint
      undetermined              no numbering to compare (an agenda item title, or the last motion in a section)

    `signed_copy_corroborates_one_side` is a lead and nothing more: a signed copy of one of the two numbers prints
    this step on this meeting's date, and no copy here prints it for the other. It corroborates that the one number
    took the step that day. It does not settle the mismatch and is no evidence against the other number, which may
    have no copy in this corpus (`signed_copy_in_corpus`) or may have taken its own step at the same meeting
    (`same_step_decided_elsewhere_at_this_meeting`): a motion filed under the wrong agenda item looks exactly so."""
    signed = {f"Bylaw {str(b.get('bylaw_number')).strip()}": signed_dates(b.get("full_text"))
              for b in corpus.get("bylaws", []) if str(b.get("bylaw_number") or "").strip()}
    elsewhere: dict[tuple, list[dict]] = defaultdict(list)
    for claim in claims:
        if claim["kind"] in ("adopted", "reading") and claim["decided"]:
            for name in claim["instruments"]:
                elsewhere[(claim["kind"], name)].append(claim)
    rows = []
    for claim in claims:
        other = claim.get("other_heading")
        if not other:
            continue
        steps = ["adopted"] if claim["kind"] == "adopted" else claim["stages"]

        def about(name: str) -> dict:
            dates = signed.get(name)
            same = [c for c in elsewhere[(claim["kind"], name)] if c["meeting_id"] != claim["meeting_id"]
                    and (claim["kind"] == "adopted" or set(c["stages"]) & set(claim["stages"]))]
            here = [c for c in elsewhere[(claim["kind"], name)] if c["meeting_id"] == claim["meeting_id"] and c is not claim
                    and not c.get("other_heading") and (claim["kind"] == "adopted" or set(c["stages"]) & set(claim["stages"]))]
            return {"instrument": name, "matter_ids": owners.get(name, []),
                    "signed_copy_in_corpus": name in signed,
                    "signed_copy_dates": dates if dates else None,
                    "signed_copy_prints_this_step_on_this_date": bool(dates and claim["date"] and steps
                                                                     and all(dates.get(step) == claim["date"] for step in steps)),
                    # The same step on this number under a heading of its own at this meeting: the motion listed here
                    # then repeats a decision the minutes already print, which points at the motion's number.
                    "same_step_decided_elsewhere_at_this_meeting": list(dict.fromkeys(c["ref"] for c in here))[:6],
                    "same_step_decided_at_other_meetings": [{"date": c["date"], "ref": c["ref"]} for c in same][:6]}

        heading_side = [about(name) for name in other["heading_bylaws"]]
        motion_side = [about(name) for name in claim["instruments"]]
        for_heading = any(r["signed_copy_prints_this_step_on_this_date"] for r in heading_side)
        for_motion = any(r["signed_copy_prints_this_step_on_this_date"] for r in motion_side)
        follows = (other["sequence"] or {}).get("next_follows_directly")
        rows.append({
            "ref": claim["ref"], "date": claim["date"], "meeting_id": claim["meeting_id"], "agenda_item_id": claim.get("agenda_item_id"),
            "kind": claim["kind"], "stages": claim["stages"], "result": claim["result"],
            "motion": _short(claim["quote"]), "motion_names": claim["instruments"],
            "heading": other["heading"], "heading_names": other["heading_bylaws"], "heading_stage": other["heading_stage"],
            "heading_source": other["source"], "next_heading": other["next_heading"], "sequence": other["sequence"],
            "page_break_between_heading_and_motion": other["page_break_between_heading_and_motion"],
            "assessment": "possible_text_loss" if follows is False else "heading_and_motion_adjacent" if follows else "undetermined",
            # A signed copy prints this step on this date for one side only. Corroboration of that side, and a lead:
            # it does not settle the mismatch and says nothing against the other number. Null is the usual answer.
            "signed_copy_corroborates_one_side": "heading" if for_heading and not for_motion else "motion" if for_motion and not for_heading else None,
            "heading_bylaws_in_the_record": heading_side, "motion_bylaws_in_the_record": motion_side,
            "read_by_the_census_as": {"instruments": claim["instruments"], "decided": claim["decided"], "conflict": claim.get("conflict")},
        })
    return sorted(rows, key=lambda r: (str(r["date"]), r["ref"]))


def reconcile_signed(corpus: dict, claims: list[dict], owners: dict[str, list[int]]) -> dict:
    adopted: dict[str, set[str]] = defaultdict(set)
    for claim in claims:
        if claim["kind"] == "adopted" and claim["decided"] and claim["date"]:
            for name in claim["instruments"]:
                adopted[name].add(claim["date"])
    out = {"agrees": 0, "copies_without_adoption_date": 0, "date_conflict": [], "signed_without_decision": [],
           "decision_without_signed_date": 0}
    signed_names = set()
    for bylaw in corpus.get("bylaws", []):
        number = str(bylaw.get("bylaw_number") or "").strip()
        if not number:
            continue
        name = f"Bylaw {number}"
        dates = signed_dates(bylaw.get("full_text"))
        if "adopted" not in dates:
            out["copies_without_adoption_date"] += 1
            continue
        signed_names.add(name)
        record = {"instrument": name, "bylaw_id": bylaw["id"], "signed_adopted": dates["adopted"],
                  "matter_ids": owners.get(name, [])}
        if dates["adopted"] in adopted.get(name, set()):
            out["agrees"] += 1
        elif adopted.get(name):
            out["date_conflict"].append({**record, "decided_on": sorted(adopted[name])})
        else:
            out["signed_without_decision"].append(record)
    out["decision_without_signed_date"] = len([n for n in adopted if n not in signed_names])
    return out


def missing_evidence(corpus: dict, claims: list[dict], owners: dict[str, list[int]], signed: dict, today: str) -> dict:
    matters = {m["id"]: m for m in corpus.get("matters", [])}
    decided: dict[str, list[dict]] = defaultdict(list)
    for claim in claims:
        if claim["decided"]:
            for name in claim["instruments"]:
                decided[name].append(claim)
    signed_names = {r["instrument"] for r in signed["signed_without_decision"]} | {r["instrument"] for r in signed["date_conflict"]}
    status_without = []
    for matter in matters.values():
        names = sorted(matter_identifiers(matter)) if visible(matter) else []
        if names and (matter.get("status") or "").strip().lower() == "adopted":
            if not any(c["kind"] == "adopted" for n in names for c in decided.get(n, [])) and not any(n in signed_names for n in names):
                status_without.append({"matter_id": matter["id"], "title": matter.get("title"), "instruments": names})
    stalled = []
    for name, rows in sorted(decided.items()):
        if len(owners.get(name, [])) != 1 or any(c["kind"] in ("adopted", "rescinded", "repealed") for c in rows):
            continue
        third = [c["date"] for c in rows if c["kind"] == "reading" and "third" in c["stages"] and c["date"]]
        if third and _months_between(max(third), today) >= STALLED_MONTHS:
            stalled.append({"instrument": name, "matter_id": owners[name][0], "third_reading": max(third)})
    return {"signed_adoption_without_minutes_decision": signed["signed_without_decision"],
            "signed_date_differs_from_minutes": signed["date_conflict"],
            "status_adopted_without_decision": status_without,
            "third_reading_without_later_step": stalled}


def unattached_minutes(corpus: dict) -> dict:
    """Minutes text filed under no agenda item: how much of it holds decisions, by year."""
    dates = {m["id"]: _day(m["meeting_date"]) for m in corpus.get("meetings", [])}
    by_year: dict[str, Counter] = defaultdict(Counter)
    unread = []
    totals = Counter()
    for section in corpus.get("sections", []):
        blocks = decision_blocks(section.get("section_text"))
        attached = bool(section.get("agenda_item_id"))
        year = (dates.get(section["meeting_id"]) or "unknown")[:4]
        counter = by_year[year]
        counter["sections"] += 1
        totals["sections"] += 1
        if not attached:
            counter["unattached_sections"] += 1
            totals["unattached_sections"] += 1
            counter["unattached_decisions"] += sum(1 for b in blocks if b["body"])
            totals["unattached_decisions"] += sum(1 for b in blocks if b["body"])
            if any(b["body"] for b in blocks):
                totals["unattached_sections_with_decisions"] += 1
        for block in blocks:
            if not block["body"]:
                totals["outcomes_without_operative_text"] += 1
                if len(unread) < 50:
                    unread.append({"ref": f"section:{section['id']}", "date": dates.get(section["meeting_id"]),
                                   "outcome": block["outcome_quote"], "offset": block["start"]})
    return {"totals": dict(totals), "by_year": {y: dict(c) for y, c in sorted(by_year.items())},
            "outcomes_without_operative_text_sample": unread}


def split_street(street: str | None) -> tuple[str, str | None]:
    """"Millstream Avenue" -> ("millstream", "Avenue"); a street with no known type keeps its whole name."""
    words = (street or "").split()
    if len(words) >= 2 and words[-1].lower().rstrip(".") in TYPES:
        return " ".join(words[:-1]).lower(), TYPES[words[-1].lower().rstrip(".")]
    return " ".join(words).lower(), None


def street_index(streets: list[str]) -> dict[str, set[str]]:
    index: dict[str, set[str]] = defaultdict(set)
    for street in streets:
        name, kind = split_street(street)
        if kind:
            index[name].add(kind)
    return index


def _alias_of(prop: dict) -> int | None:
    return prop.get("merged_into")


def property_census(corpus: dict, streets: list[str]) -> dict:
    official = street_index(streets)
    matters = {m["id"]: m for m in corpus.get("matters", [])}
    items = {i["id"]: i for i in corpus.get("agenda_items", [])}
    props = corpus.get("properties", [])
    live = [p for p in props if not _alias_of(p)]
    linked: dict[int, set[int]] = defaultdict(set)
    for link in corpus.get("property_links", []):
        if link.get("hidden"):
            continue
        matter_id = link.get("matter_id") or (items.get(link.get("agenda_item_id")) or {}).get("matter_id")
        if matter_id and matter_id in matters and visible(matters[matter_id]):
            linked[link["property_id"]].add(matter_id)
    lots = [p for p in live if p.get("civic_number") and not p.get("hidden")]
    multi = [p for p in lots if len(linked[p["id"]]) > 1]
    groups: dict[tuple, list[dict]] = defaultdict(list)
    not_listed = Counter()
    for prop in live:
        name, kind = split_street(prop.get("street"))
        groups[(prop.get("civic_number") or "", name)].append({**prop, "_type": kind})
        if kind and official and kind not in official.get(name, set()):
            not_listed[f"{name} {kind}".title()] += 1
    pairs = []
    for (civic, name), rows in sorted(groups.items()):
        kinds = {r["_type"] for r in rows if r["_type"]}
        if len(kinds) < 2:
            continue
        types = official.get(name, set())
        points = {(round(r["lat"], 5), round(r["lng"], 5)) for r in rows if r.get("lat") is not None}
        verdict = ("single_official_type" if len(types) == 1 and types & kinds else
                   "several_official_types" if len(types) > 1 else "name_not_in_street_list")
        canonical = next((r for r in rows if len(types) == 1 and r["_type"] in types), None)
        pairs.append({
            "civic_number": civic, "street_name": name, "is_street_page": civic == "",
            "rows": [{"property_id": r["id"], "address": r.get("address"), "type": r["_type"], "hidden": bool(r.get("hidden")),
                      "matter_ids": sorted(linked[r["id"]])} for r in sorted(rows, key=lambda r: r["id"])],
            "official_types": sorted(types), "street_list": verdict,
            # The same pin is what a geocoder returns for a street it could not place exactly: support, never proof.
            "same_coordinates": len(points) == 1 and sum(1 for r in rows if r.get("lat") is not None) > 1,
            "proposed_alias": ({"alias_property_ids": [r["id"] for r in rows if r["id"] != canonical["id"]],
                                "of_property_id": canonical["id"]} if verdict == "single_official_type" and canonical else None),
        })
    return {
        "visible_numbered_properties": len(lots),
        "multi_matter_properties": len(multi),
        "multi_matter_distribution": dict(sorted(Counter(len(linked[p["id"]]) for p in multi).items())),
        "alias_rows": sum(1 for p in props if _alias_of(p)),
        "suffix_pairs": pairs,
        "suffix_pairs_by_street_list": dict(Counter(p["street_list"] for p in pairs)),
        "streets_not_in_city_list": dict(not_listed.most_common(40)),
        "_linked": linked,
    }


def continuation_candidates(corpus: dict, claims: list[dict], properties: dict) -> dict:
    """Matters with no instrument of their own whose site later has exactly one bylaw decided.

    A site is a lot plus the spellings already merged into it and any spelling the City's street
    list shows is the same street. The result is a proposal for an editor. Other matters on the
    site are listed with it and are never linked: separate applications on one lot stay separate.
    """
    matters = {m["id"]: m for m in corpus.get("matters", [])}
    linked: dict[int, set[int]] = properties["_linked"]
    site_of: dict[int, int] = {}
    for prop in corpus.get("properties", []):
        site_of[prop["id"]] = _alias_of(prop) or prop["id"]
    unaccepted: dict[int, str] = {}
    for pair in properties["suffix_pairs"]:
        if pair["proposed_alias"]:
            for alias in pair["proposed_alias"]["alias_property_ids"]:
                site_of[alias] = site_of.get(pair["proposed_alias"]["of_property_id"], pair["proposed_alias"]["of_property_id"])
                unaccepted[alias] = "spelling_variant_single_official_type"
    site_matters: dict[int, set[int]] = defaultdict(set)
    matter_sites: dict[int, set[int]] = defaultdict(set)
    via_variant: dict[int, bool] = defaultdict(bool)
    for property_id, ids in linked.items():
        site = site_of.get(property_id, property_id)
        site_matters[site] |= ids
        for matter_id in ids:
            matter_sites[matter_id].add(site)
            via_variant[matter_id] |= property_id in unaccepted
    first_decision: dict[str, str] = {}
    for claim in claims:
        if claim["decided"] and claim["date"]:
            for name in claim["instruments"]:
                first_decision[name] = min(first_decision.get(name, claim["date"]), claim["date"])
    out = {"proposed": [], "several_instruments_in_window": [], "no_instrument_in_window": 0}
    for matter in sorted(matters.values(), key=lambda m: m["id"]):
        if not visible(matter) or matter_identifiers(matter) or not matter.get("first_seen"):
            continue
        start = _day(matter["first_seen"])
        end = _day(matter.get("last_seen")) or start
        others = sorted({m for site in matter_sites.get(matter["id"], ()) for m in site_matters[site]} - {matter["id"]})
        if not others:
            continue
        fits, same_site = [], []
        for other in others:
            names = sorted(matter_identifiers(matters[other]))
            in_window = [n for n in names if n in first_decision and start <= first_decision[n]
                         and _months_between(end, first_decision[n]) <= CONTINUATION_MONTHS
                         and application_agrees(matter.get("title"), n)]
            same_site.append({"matter_id": other, "title": matters[other].get("title"), "instruments": names,
                              "first_decisions": {n: first_decision.get(n) for n in names},
                              "in_window": bool(in_window)})
            fits += [(other, n) for n in in_window]
        if not fits:
            out["no_instrument_in_window"] += 1
            continue
        record = {"matter_id": matter["id"], "title": matter.get("title"), "first_seen": start, "last_seen": end,
                  "site_match": "spelling_variant_single_official_type" if via_variant[matter["id"]] else "same_property",
                  "same_site_matters": same_site}
        if len(fits) == 1:
            out["proposed"].append({**record, "instrument": fits[0][1], "instrument_matter_id": fits[0][0],
                                    "first_decision": first_decision[fits[0][1]]})
        else:
            out["several_instruments_in_window"].append({**record, "instruments": [n for _, n in fits]})
    return out


# A shared lot says where, not what. A budget line or a letter about a lot is not the application a
# permit or bylaw decided there, so a continuation is proposed only when the matter reads as that kind of application.
_APPLICATION = {
    "Bylaw": re.compile(r"\b(?:re-?zon\w*|zoning|official community plan|ocp|road closure|housing agreement|bylaw)\b", re.I),
    "TUP": re.compile(r"\btemporary use\b", re.I),
    "DVP": re.compile(r"\bvariance\b", re.I),
    "DP": re.compile(r"\bdevelopment permit\b", re.I),
    "Z": re.compile(r"\bre-?zon\w*\b", re.I), "RZ": re.compile(r"\bre-?zon\w*\b", re.I), "REZ": re.compile(r"\bre-?zon\w*\b", re.I),
    "OCP": re.compile(r"\b(?:official community plan|ocp)\b", re.I),
}


def application_agrees(title: str | None, instrument: str) -> bool:
    pattern = _APPLICATION.get(instrument.split(" ", 1)[0])
    return bool(pattern and pattern.search(title or ""))


def _sample(rows: list, count: int, seed: int) -> list:
    return rows if len(rows) <= count else random.Random(seed).sample(rows, count)


def run_census(corpus: dict, streets: list[str], *, today: str | None = None, seed: int = 20270101, sample: int = 40) -> dict:
    today = today or date.today().isoformat()
    claims = derive_claims(corpus)
    owners = matter_instrument_index(corpus.get("matters", []))
    adoptions = reconcile_adoptions(corpus, claims)
    signed = reconcile_signed(corpus, claims, owners)
    properties = property_census(corpus, streets)
    continuations = continuation_candidates(corpus, claims, properties)
    properties.pop("_linked")
    held = guarded(claims, owners)
    conflicts = record_conflicts(claims, owners)
    other_bylaw = headings_naming_another_bylaw(corpus, claims, owners)
    kinds = Counter(c["kind"] + ("/decided" if c["decided"] else "") for c in claims)
    matters = [m for m in corpus.get("matters", []) if visible(m)]
    return {
        "census_version": CENSUS_VERSION, "rule_version": RULE_VERSION, "as_of": today, "seed": seed,
        "wrote_nothing": True, "model_calls": 0,
        "inputs": {name: len(corpus.get(name, [])) for name in
                   ("meetings", "agenda_items", "motions", "sections", "matters", "bylaws", "properties", "property_links")},
        "summary": {
            "claims_by_kind": dict(sorted(kinds.items())),
            "visible_matters": len(matters),
            "visible_matters_with_instrument": sum(1 for m in matters if matter_identifiers(m)),
            "instruments_named_by_more_than_one_matter": sum(1 for ids in owners.values() if len(ids) > 1),
            "adoptions_attached_to_their_matter": len(adoptions["attached"]),
            "unlinked_adoptions": len(adoptions["unlinked"]),
            "unlinked_adoptions_by_where": dict(Counter(r["where"] for r in adoptions["unlinked"])),
            "unlinked_adoptions_where_status_is_not_adopted": sum(1 for r in adoptions["unlinked"] if not r["status_says_adopted"]),
            # The records show a clean adoption of the same bylaw at another meeting too: the date is not settled.
            "unlinked_adoptions_with_another_adoption_date": sum(1 for r in adoptions["unlinked"] if r["adopted_at_other_meetings"]),
            "adoptions_with_ambiguous_owner": len(adoptions["ambiguous_owner"]),
            "adoptions_of_instruments_no_matter_names": len(adoptions["no_matter"]),
            "guarded": {k: len(v) for k, v in held.items()},
            "record_conflicts": {k: len(v) for k, v in conflicts.items()},
            # Listed for review only. These motions are still counted as decisions on the bylaw they print.
            "headings_naming_another_bylaw": {"total": len(other_bylaw), **dict(sorted(Counter(r["assessment"] for r in other_bylaw).items())),
                                              "signed_copy_corroborates_one_side": sum(1 for r in other_bylaw if r["signed_copy_corroborates_one_side"])},
            "signed_bylaws": {k: (len(v) if isinstance(v, list) else v) for k, v in signed.items()},
            "continuation_candidates": {"proposed": len(continuations["proposed"]),
                                        "several_instruments_in_window": len(continuations["several_instruments_in_window"]),
                                        "no_instrument_in_window": continuations["no_instrument_in_window"]},
        },
        "unlinked_adoptions": adoptions["unlinked"],
        "ambiguous_owner": adoptions["ambiguous_owner"],
        "missing_evidence": missing_evidence(corpus, claims, owners, signed, today),
        "guarded": {k: _sample(v, sample, seed) for k, v in held.items()},
        "record_conflicts": conflicts,
        "headings_naming_another_bylaw": other_bylaw,
        "unattached_minutes": unattached_minutes(corpus),
        "properties": properties,
        "continuation_candidates": continuations,
        # Fixed-seed rows for a person to check by hand: precision from the first list, misses from the second.
        "review_sample": {"unlinked_adoptions": _sample(adoptions["unlinked"], sample, seed),
                          "attached_adoptions": _sample(adoptions["attached"], sample, seed)},
    }


def summary_markdown(report: dict) -> str:
    s = report["summary"]
    p = report["properties"]
    u = report["unattached_minutes"]["totals"]
    m = report["missing_evidence"]
    lines = [
        f"# Record census ({report['as_of']}, {report['rule_version']})", "",
        "Read-only, no model calls. Counts are leads for review, not corrections.", "",
        "| Measure | Count |", "| --- | --- |",
        f"| Visible matters / with an instrument | {s['visible_matters']} / {s['visible_matters_with_instrument']} |",
        f"| Adoptions filed under their own matter | {s['adoptions_attached_to_their_matter']} |",
        f"| Unlinked adoptions | {s['unlinked_adoptions']} ({json.dumps(s['unlinked_adoptions_by_where'])}) |",
        f"| ...where the matter's status is not Adopted | {s['unlinked_adoptions_where_status_is_not_adopted']} |",
        f"| ...where the records show another adoption date too | {s['unlinked_adoptions_with_another_adoption_date']} |",
        f"| Adoptions of a bylaw two live matters name | {s['adoptions_with_ambiguous_owner']} |",
        f"| Guarded: carried proposals to adopt / conditional / defeated / consent to another body's bylaw | {s['guarded']['carried_proposal_to_adopt']} / {s['guarded']['conditional_adoption']} / {s['guarded']['defeated_adoption']} / {s['guarded']['consent_to_another_body']} |",
        f"| Record conflicts: heading disagrees with motion / bylaw adopted at more than one meeting | {s['record_conflicts']['heading_disagrees_with_motion']} / {s['record_conflicts']['adopted_at_more_than_one_meeting']} |",
        f"| Headings naming another bylaw than their motion, for review: possible text loss / heading and motion adjacent / undetermined / a signed copy corroborates one side (a lead, not a settlement) | {s['headings_naming_another_bylaw'].get('possible_text_loss', 0)} / {s['headings_naming_another_bylaw'].get('heading_and_motion_adjacent', 0)} / {s['headings_naming_another_bylaw'].get('undetermined', 0)} / {s['headings_naming_another_bylaw']['signed_copy_corroborates_one_side']} |",
        f"| Signed adoption date agrees with minutes / differs / no decision found | {s['signed_bylaws']['agrees']} / {s['signed_bylaws']['date_conflict']} / {s['signed_bylaws']['signed_without_decision']} |",
        f"| Status Adopted with no decision or signed date | {len(m['status_adopted_without_decision'])} |",
        f"| Third reading with no later step after {STALLED_MONTHS} months | {len(m['third_reading_without_later_step'])} |",
        f"| Unattached minutes sections / holding decisions / decisions in them | {u.get('unattached_sections', 0)} / {u.get('unattached_sections_with_decisions', 0)} / {u.get('unattached_decisions', 0)} |",
        f"| Outcomes with no operative text read | {u.get('outcomes_without_operative_text', 0)} |",
        f"| Visible numbered properties / linking several matters | {p['visible_numbered_properties']} / {p['multi_matter_properties']} |",
        f"| Address pairs differing only in street type | {len(p['suffix_pairs'])} ({json.dumps(p['suffix_pairs_by_street_list'])}) |",
        f"| Continuation candidates proposed / held as ambiguous | {s['continuation_candidates']['proposed']} / {s['continuation_candidates']['several_instruments_in_window']} |",
    ]
    return "\n".join(lines) + "\n"
