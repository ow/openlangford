"""The ``speaker-names`` stage: name diarized transcript labels from evidence.

Reads a meeting's transcript rows, minutes roster (attendance), motions,
chair and voice centroids; asks ``speaker_identity.identify_meeting`` who each
label is; writes the names onto still-anonymous rows; and grows the voice
fingerprints from what it named.

Writes, per meeting:
- ``transcript_segments``: ``person_id``, ``speaker_name`` (the person's name) and
  ``attribution_source = 'SPEAKER_EVIDENCE'``, only on rows that have no person,
  are not verified and come from diarization (``UNNAMED_SOURCES``).
- ``meetings.meta.speaker_identity``: version, every decision with its evidence,
  held labels with the reason, and the row ids changed (so a re-run or a
  correction can revert exactly those rows).
- ``voice_exemplars``: one embedding per (meeting, label) for officials named here,
  subject to the drift guards; then each touched person's ``voice_fingerprints``
  row is recomputed as the mean of their exemplars.

Fingerprint design (self-reinforcing, guarded):
- Exemplars, not one blended vector: a person's voice is the set of per-meeting
  label centroids that evidence named, so different rooms/mics are covered and a
  bad exemplar can be removed without unwinding a running average.
- Only strong sources add exemplars: text evidence (calls, minutes motions,
  introductions, chair), a manual /speaker-alias mapping, or a voice-only match
  at >= ``VOICE_EXEMPLAR_MIN_SIMILARITY``/``VOICE_EXEMPLAR_MIN_MARGIN``. Only
  minutes-roster officials get exemplars; residents' voices are never stored.
- Drift check: once a person has ``DRIFT_MIN_EXEMPLARS`` evidenced exemplars, a new
  one must be >= ``DRIFT_MIN_SIMILARITY`` to their evidenced mean and beat every
  other person's mean by ``DRIFT_MIN_LEAD``, else it is rejected (and recorded).
- Manual mappings are the strongest anchor: a manual ``voice_fingerprints`` row
  (``source = 'manual'``) is copied in as a ``manual`` exemplar, is never
  overwritten, and is preferred as the drift reference.
- Confidence grows with evidence: ``voice_fingerprints.exemplar_count`` /
  ``meeting_count`` and ``confidence = n / (n + 2)``.
- Rebuild: ``--stage voice-fingerprints --target PERSON_ID`` (or no target for
  everyone) drops a person's non-manual exemplars and re-derives them from the
  meetings whose stored decisions name them with text evidence only.
"""

from __future__ import annotations

import json
import os
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path

from pipeline.ingestion import speaker_identity as si
from pipeline.paths import BASE_DIR

ARCHIVE_BASE = Path(os.environ.get("ARCHIVE_BASE_DIR") or BASE_DIR)
TRANSCRIPT_EXCLUDED = ("_raw_transcript", "_segments", "_benchmark", "_gemini_speakers")
TEXT_KINDS = {"called", "introduced", "sworn", "chair", "moved", "seconded", "role"}
# public_speaker_names decisions that withhold a name: an admin chose "Keep anonymous", or has not decided yet.
WITHHELD_STATUSES = ("anonymous", "review")
ROLE_MAX_DAYS = 400


def _pages(build, size: int = 1000) -> list[dict]:
    rows, start = [], 0
    while True:
        chunk = build().range(start, start + size - 1).execute().data or []
        rows.extend(chunk)
        if len(chunk) < size:
            return rows
        start += size


# ── inputs ───────────────────────────────────────────────────────────────


def archive_transcript(archive_path: str | None) -> dict | None:
    if not archive_path:
        return None
    folder = ARCHIVE_BASE / archive_path
    if (folder / "shared_media.json").exists():
        return None
    files = sorted(p for p in (folder / "Audio").glob("*.json") if not any(x in p.name for x in TRANSCRIPT_EXCLUDED))
    if len(files) != 1:
        return None
    try:
        data = json.loads(files[0].read_text())
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def minutes_text(archive_path: str | None) -> str:
    if not archive_path:
        return ""
    path = ARCHIVE_BASE / archive_path / "minutes.md"
    try:
        return path.read_text()
    except OSError:
        return ""


def recover_labels(rows: list[dict], transcript: dict | None) -> dict[int, str]:
    """Raw diarization label for rows whose speaker_name was replaced by a legacy name."""
    if not transcript:
        return {}
    by_time = defaultdict(set)
    for seg in transcript.get("segments") or []:
        if isinstance(seg, dict) and seg.get("start") is not None and seg.get("end") is not None:
            by_time[(round(float(seg["start"]), 2), round(float(seg["end"]), 2))].add(seg.get("speaker") or "")
    out = {}
    for r in rows:
        if si.is_diarized_label(r.get("speaker_name")):
            continue
        labels = by_time.get((round(r["start_time"] or 0, 2), round(r["end_time"] or 0, 2)), set())
        if len(labels) == 1:
            out[r["id"]] = next(iter(labels))
    return out


def meeting_inputs(sb, meeting_id: int) -> dict:
    meeting = (
        sb.table("meetings").select("id, meeting_date, archive_path, chair_person_id, meta")
        .eq("id", meeting_id).execute().data
    )
    if not meeting:
        raise ValueError(f"meeting {meeting_id} not found")
    meeting = meeting[0]
    rows = _pages(lambda: sb.table("transcript_segments").select(
        "id, speaker_name, person_id, start_time, end_time, text_content, attribution_source, is_verified"
    ).eq("meeting_id", meeting_id).order("start_time").order("id"))
    attendees = [
        {"id": a["person_id"], "name": (a.get("people") or {}).get("name")}
        for a in sb.table("attendance").select("person_id, people(name)").eq("meeting_id", meeting_id).execute().data or []
    ]
    motions = []
    for mo in sb.table("motions").select(
        "id, mover_id, seconder_id, text_content, time_offset_seconds, agenda_items(discussion_start_time)"
    ).eq("meeting_id", meeting_id).execute().data or []:
        t = mo.get("time_offset_seconds")
        if t is None:
            t = (mo.get("agenda_items") or {}).get("discussion_start_time")
        motions.append({**mo, "time": t})
    items = sb.table("agenda_items").select("id, title, discussion_start_time, discussion_end_time") \
        .eq("meeting_id", meeting_id).execute().data or []
    meta = meeting.get("meta") or {}
    centroids = meta.get("speaker_centroids") or {}
    need_json = not centroids or any(r["person_id"] and not si.is_diarized_label(r["speaker_name"]) for r in rows)
    transcript = archive_transcript(meeting.get("archive_path")) if need_json else None
    if not centroids and transcript:
        centroids = transcript.get("speaker_centroids") or {}
    return {
        "meeting": meeting, "rows": rows, "attendees": attendees, "motions": motions,
        "minutes": minutes_text(meeting.get("archive_path")), "centroids": centroids,
        "recovered": recover_labels(rows, transcript), "items": items,
    }


def withheld_people(sb, people: list[dict]) -> dict[int, str]:
    """People whose name an admin withheld (or has yet to decide) as a public speaker.

    Matched by surname plus first name or initial against the transcribed and
    display names; such a person is never named here unless the minutes roster
    lists them at that meeting in an official capacity.
    """
    from pipeline.ingestion.participation_validation import folded

    rows = sb.table("public_speaker_names").select("transcribed_name, display_name, status").in_(
        "status", list(WITHHELD_STATUSES)).execute().data or []
    out = {}
    for row in rows:
        for name in {row.get("transcribed_name"), row.get("display_name")} - {None, ""}:
            words = folded(name)
            if len(words) < 2:
                continue
            given, surname = words[0], words[-1]
            for p in people:
                pw = folded(p.get("name") or "")
                if len(pw) < 2 or pw[-1] != surname:
                    continue
                if pw[0] == given or (len(pw[0]) == 1 and pw[0] == given[:1]) or (len(given) == 1 and given == pw[0][:1]):
                    out[p["id"]] = row["status"]
    return out


def hold_withheld(labels: dict, roster_ids: set, withheld: dict) -> int:
    """Unname labels whose person an admin kept anonymous (or hasn't decided), unless the
    minutes list them at this meeting (then they spoke in an official capacity)."""
    n = 0
    for entry in labels.values():
        pid = entry.get("person_id")
        if pid and pid not in roster_ids and pid in withheld:
            entry["held"] = "public_name_withheld"
            entry.pop("person_id")
            n += 1
    return n


def role_directory(people: list[dict]) -> dict[str, list[tuple]]:
    """Spoken role key -> [(meeting date, person id)] from every archived minutes header."""
    import re
    from datetime import date

    by_initial = defaultdict(list)
    for p in people:
        words = (p.get("name") or "").replace(".", ". ").split()
        if len(words) >= 2:
            by_initial[(words[0][0].upper(), words[-1].casefold())].append(p["id"])
    out = defaultdict(list)
    root = ARCHIVE_BASE / "archive"
    for path in root.glob("*/*/*/*/*/minutes.md") if root.exists() else []:
        m = re.search(r"(\d{4})-(\d{2})-(\d{2})", path.parent.name)
        if not m:
            continue
        try:
            when = date(int(m[1]), int(m[2]), int(m[3]))
            text = path.read_text()
        except (OSError, ValueError):
            continue
        for initial, surname, role in si.parse_roles(text):
            ids = by_initial.get((initial, surname.casefold()), [])
            if len(ids) != 1:
                continue
            for key in si.role_keys(role):
                out[key].append((when, ids[0]))
    return dict(out)


def roles_for(directory: dict, meeting_date) -> dict[str, int]:
    """Who held each role nearest the meeting date (within ROLE_MAX_DAYS); ties between people drop the role."""
    from datetime import date

    if not directory or not meeting_date:
        return {}
    d = date.fromisoformat(str(meeting_date)[:10])
    out = {}
    for key, entries in directory.items():
        dist = min(abs((w - d).days) for w, _ in entries)
        if dist > ROLE_MAX_DAYS:
            continue
        holders = {pid for w, pid in entries if abs((w - d).days) == dist}
        if len(holders) == 1:
            out[key] = holders.pop()
    return out


def known_people(sb) -> list[dict]:
    """Everyone the minutes have ever listed as attending (officials), plus councillors, with their roles' dates
    and any date of death (people.meta.died_on), for who may be named at a given meeting."""
    ids = {r["person_id"] for r in _pages(lambda: sb.table("attendance").select("person_id").order("id"))}
    people = _pages(lambda: sb.table("people").select("id, name, is_councillor, meta").order("id"))
    terms = defaultdict(list)
    for m in _pages(lambda: sb.table("memberships").select("id, person_id, start_date, end_date").order("id")):
        terms[m["person_id"]].append((m.get("start_date"), m.get("end_date")))
    def died_on(p: dict):
        # An explicit date, else for someone marked in memoriam the end of their last role.
        meta = p.get("meta") or {}
        if meta.get("died_on"):
            return meta["died_on"]
        ends = [end for _, end in terms.get(p["id"], []) if end]
        return max(ends) if meta.get("in_memoriam") and ends else None

    return [{"id": p["id"], "name": p["name"], "is_councillor": p.get("is_councillor"),
             "died_on": died_on(p), "terms": terms.get(p["id"], [])}
            for p in people if p["id"] in ids or p.get("is_councillor")]


def gone_on(people: list[dict], day: str | None) -> set[int]:
    """People who had died by this date: never named, and their voices aren't candidates."""
    return {p["id"] for p in people if day and p.get("died_on") and str(p["died_on"]) <= str(day)}


def former_on(people: list[dict], day: str | None) -> set[int]:
    """People whose every recorded role had ended by this date (a former councillor). A voice match alone
    can't name them: their voice is too easily confused with whoever sits in that seat now. People with no
    role records (most staff) and future officials aren't affected."""
    if not day:
        return set()
    day = str(day)
    out = set()
    for p in people:
        terms = p.get("terms") or []
        if terms and all(end and str(end) < day for _, end in terms):
            out.add(p["id"])
    return out


def voice_barred_on(people: list[dict], day: str | None) -> set[int]:
    """A councillor outside their recorded terms needs evidence besides the voice model."""
    out = former_on(people, day)
    if day:
        for p in people:
            terms = p.get("terms") or []
            if p.get("is_councillor") and terms and all(start for start, _ in terms):
                if not any(str(start) <= str(day) and (not end or str(day) <= str(end)) for start, end in terms):
                    out.add(p["id"])
    return out


# ── exemplars / fingerprints ─────────────────────────────────────────────


class VoiceBank:
    """All exemplars in memory; updated as meetings are processed."""

    def __init__(self, rows: list[dict]):
        self.rows = []
        for r in rows:
            u = si._unit(r.get("embedding"))
            if u is not None:
                self.rows.append({**r, "_unit": u, "source_meeting_id": r["meeting_id"]})

    @classmethod
    def load(cls, sb, *, required: bool = True) -> "VoiceBank":
        try:
            return cls(_pages(lambda: sb.table("voice_exemplars").select(
                "id, person_id, meeting_id, speaker_label, embedding, source, speech_seconds"
            ).order("id")))
        except Exception as e:  # table not migrated yet: only a dry run may continue
            if required:
                raise
            print(f"  [!] voice_exemplars unavailable ({e}); dry run without voice matching")
            return cls([])

    def reference_means(self) -> dict[int, list[float]]:
        """Per person: mean of manual exemplars if any, else of evidenced ones (never voice-only)."""
        groups: dict[int, dict[str, list]] = defaultdict(lambda: defaultdict(list))
        for r in self.rows:
            groups[r["person_id"]][r["source"]].append(r["_unit"])
        out = {}
        for pid, by_source in groups.items():
            vecs = by_source.get("manual") or (by_source.get("evidence") if len(by_source.get("evidence", [])) >= si.DRIFT_MIN_EXEMPLARS else None)
            if vecs:
                out[pid] = si._unit([sum(col) / len(vecs) for col in zip(*vecs)])
        return out

    def drift_check(self, person_id: int, vec) -> tuple[bool, dict]:
        u = si._unit(vec)
        if u is None:
            return False, {"reason": "bad_vector"}
        means = self.reference_means()
        own = means.get(person_id)
        if own is None:
            return True, {"reason": "no_reference_yet"}
        sim = si._dot(u, own)
        rival = max((si._dot(u, m) for p, m in means.items() if p != person_id), default=0.0)
        info = {"similarity": round(sim, 4), "best_other": round(rival, 4)}
        if sim < si.DRIFT_MIN_SIMILARITY or sim - rival < si.DRIFT_MIN_LEAD:
            return False, {**info, "reason": "drift"}
        return True, info

    def add(self, row: dict):
        self.rows = [r for r in self.rows if not (r["meeting_id"] == row["meeting_id"] and r["speaker_label"] == row["speaker_label"])]
        u = si._unit(row["embedding"])
        if u is not None:
            self.rows.append({**row, "_unit": u, "source_meeting_id": row["meeting_id"]})

    def drop_meeting(self, meeting_id: int, keep_manual: bool = True):
        self.rows = [r for r in self.rows if r["meeting_id"] != meeting_id or (keep_manual and r["source"] == "manual")]


def import_manual_fingerprints(sb, bank: VoiceBank, dry_run: bool) -> int:
    """Copy manual /speaker-alias fingerprints into the bank as manual exemplars."""
    try:
        rows = sb.table("voice_fingerprints").select("id, person_id, embedding, source_meeting_id, source").execute().data or []
    except Exception as e:
        if not dry_run:
            raise
        print(f"  [!] voice_fingerprints.source unavailable ({e}); dry run skips manual fingerprints")
        return 0
    added = 0
    for r in rows:
        if r.get("source") != "manual" or r.get("source_meeting_id") is None or si._unit(r.get("embedding")) is None:
            continue
        label = f"manual:{r['id']}"
        if any(x["speaker_label"] == label for x in bank.rows):
            continue
        ex = {"person_id": r["person_id"], "meeting_id": r["source_meeting_id"], "speaker_label": label,
              "embedding": r["embedding"], "source": "manual", "confidence": 1.0, "speech_seconds": None,
              "evidence": {"voice_fingerprint_id": r["id"]}}
        if not dry_run:
            sb.table("voice_exemplars").upsert(ex, on_conflict="meeting_id,speaker_label").execute()
        bank.add(ex)
        added += 1
    return added


def refresh_fingerprints(sb, bank: VoiceBank, person_ids, dry_run: bool) -> int:
    """Recompute each person's aggregate voice_fingerprints row from their exemplars."""
    if dry_run or not person_ids:
        return 0
    existing = {r["person_id"]: r for r in sb.table("voice_fingerprints").select("id, person_id, source")
                .in_("person_id", sorted(person_ids)).execute().data or []}
    done = 0
    for pid in sorted(person_ids):
        if (existing.get(pid) or {}).get("source") == "manual":
            continue  # a manual mapping stays the person's fingerprint
        mine = [r for r in bank.rows if r["person_id"] == pid and r["source"] in ("evidence", "voice", "manual")]
        if not mine:
            if pid in existing:
                sb.table("voice_fingerprints").delete().eq("person_id", pid).eq("source", "aggregate").execute()
            continue
        mean = si._unit([sum(col) / len(mine) for col in zip(*(r["_unit"] for r in mine))])
        meetings = {r["meeting_id"] for r in mine}
        n = len(meetings)
        row = {"person_id": pid, "embedding": mean, "source": "aggregate",
               "source_meeting_id": max(meetings), "exemplar_count": len(mine), "meeting_count": n,
               "confidence": round(n / (n + 2), 4)}
        sb.table("voice_fingerprints").upsert(row, on_conflict="person_id").execute()
        done += 1
    return done


# ── per meeting ──────────────────────────────────────────────────────────


def _revert(sb, meeting_id: int, previous: dict, dry_run: bool) -> int:
    """Put rows this stage named back to their diarization label."""
    n = 0
    for label, entry in (previous.get("labels") or {}).items():
        ids = entry.get("segment_ids") or []
        if not ids or not entry.get("person_id"):
            continue
        n += len(ids)
        if dry_run:
            continue
        for i in range(0, len(ids), 200):
            sb.table("transcript_segments").update({
                "person_id": None, "speaker_name": label,
                "attribution_source": entry.get("previous_source") or "UNIDENTIFIED_DIARIZATION",
            }).in_("id", ids[i:i + 200]).eq("meeting_id", meeting_id).eq(
                "attribution_source", si.ATTRIBUTION_SOURCE).eq("person_id", entry["person_id"]).or_("is_verified.eq.false,is_verified.is.null").execute()
    return n


PUBLIC_SOURCE = "PUBLIC_INTRODUCTION"


def public_context(sb) -> dict:
    """Run-wide inputs for naming residents and guests: registry, statement names, published names, admin decisions."""
    from pipeline.ingestion.participation_validation import load_name_evidence

    registry, statements = load_name_evidence(sb)
    names = _pages(lambda: sb.table("public_speaker_names")
                   .select("agenda_item_id, name_key, display_name, status, decided_at").order("id"))
    decisions = defaultdict(dict)
    for r in names:
        if r["decided_at"]:
            decisions[r["agenda_item_id"]][r["name_key"]] = {"status": r["status"], "display_name": r["display_name"]}
    return {"registry": registry, "statements": statements, "names": names, "decisions": decisions}


def minutes_speakers(sb, meeting_id: int) -> list[dict]:
    from pipeline.ingestion.participation_names import parse_minutes_speakers

    docs = [d["id"] for d in sb.table("documents").select("id, category").eq("meeting_id", meeting_id).execute().data or []
            if (d.get("category") or "").lower().startswith("minutes")]
    if not docs:
        return []
    return parse_minutes_speakers(_pages(lambda: sb.table("document_sections").select("id, section_title, section_text")
                                         .in_("document_id", docs).order("id")))


def resolve_public_speakers(sb, meeting_id: int, data: dict, turns: list, ctx: dict,
                            people: list[dict], voice_barred: set[int]) -> list[dict]:
    from pipeline.ingestion import public_speakers as ps

    intros = ps.introductions(turns, data["items"])
    if not intros:
        return []
    # A later councillor can appear in an older meeting as a member of the public.
    officials = si.candidates_from_people([p for p in data["attendees"] + [
        p for p in people if p.get("is_councillor")
    ] if p["id"] not in voice_barred])
    minutes = minutes_speakers(sb, meeting_id) + ps.title_names(data["items"])
    published = sorted({r["display_name"] for r in ctx["names"] if r["status"] == "published" and r["display_name"]})
    return ps.resolve(intros, people=ctx["registry"], statement_names=ctx["statements"], minutes=minutes,
                      published=published, decisions=ctx["decisions"], officials=officials)


def reserve_public_segments(turns: list, resolved: list[dict]) -> tuple[set[int], set[str]]:
    """Do not let an official's voice match override a credible turn at the public mic."""
    from pipeline.ingestion import public_speakers as ps

    ids, labels = set(), set()
    for r in resolved:
        role = (r["item"].get("title") or "").casefold()
        if "public participation" not in role and "public hearing" not in role:
            continue
        text = r["introduction"] or ""
        record = r["record"]
        corroborated = record["status"] == "published" and record["basis"] != "introduction"
        explicit = any(pattern.search(text) for pattern in (ps.MY_NAME, ps.I_AM, ps.NAME_STREET, ps.RESIDENCY_INTRO))
        if not (corroborated or explicit):
            continue
        labels.add(r["label"])
        for j in ps.span(turns, r["turn"], r["label"], r["item"]):
            ids.update(turns[j].segment_ids)
    return ids, labels


def name_public_speakers(sb, meeting_id: int, turns: list, resolved: list[dict], rows: list[dict],
                         skip_labels: set, ours_public: set, reserved: set[int], *, dry_run: bool) -> tuple[list[dict], int]:
    """Write public introductions, including protected turns of a mixed diarization label."""
    from pipeline.ingestion import public_speakers as ps

    by_id = {r["id"]: r for r in rows}
    records, written, claimed = [], 0, set()
    for r in resolved:
        rec, item = r["record"], r["item"]
        segs = [sid for j in ps.span(turns, r["turn"], r["label"], item) for sid in turns[j].segment_ids]
        if r["label"] in skip_labels and not reserved.intersection(segs):
            continue
        targets = [sid for sid in segs if (r["label"] not in skip_labels or sid in reserved)
                   and sid not in claimed and by_id.get(sid)
                   and not by_id[sid].get("is_verified") and not by_id[sid].get("person_id")
                   and (sid in ours_public or by_id[sid].get("attribution_source") in si.UNNAMED_SOURCES)]
        if not dry_run:
            sb.table("public_speaker_names").upsert({
                "meeting_id": meeting_id, "agenda_item_id": item["id"], "name_key": rec["key"],
                "transcribed_name": rec["transcribed"], "display_name": rec.get("display"), "status": rec["status"],
                "basis": rec["basis"], "conflict": rec.get("conflict") or {}, "source_segment_ids": turns[r["turn"]].segment_ids,
                "start_time": turns[r["turn"]].start,
            }, on_conflict="agenda_item_id,name_key", ignore_duplicates=True).execute()
        shown = rec["status"] == "published" and rec.get("display")
        entry = {"label": r["label"], "agenda_item_id": item["id"], "key": rec["key"], "status": rec["status"],
                 "basis": rec["basis"], "display": rec.get("display"), "segment_ids": targets if shown else [],
                 "previous_source": Counter(("UNIDENTIFIED_DIARIZATION" if sid in ours_public else by_id[sid]["attribution_source"])
                                            for sid in targets).most_common(1)[0][0] if targets else None}
        records.append(entry)
        if not shown or not targets:
            continue
        claimed.update(targets)
        written += len(targets)
        if dry_run:
            continue
        for i in range(0, len(targets), 200):
            sb.table("transcript_segments").update({"speaker_name": rec["display"], "attribution_source": PUBLIC_SOURCE}) \
                .in_("id", targets[i:i + 200]).eq("meeting_id", meeting_id).is_("person_id", "null").execute()
    return records, written


def _revert_public(sb, meeting_id: int, previous: dict, dry_run: bool) -> int:
    """Put rows named from introductions back to their diarization label."""
    n = 0
    for entry in previous.get("public") or []:
        ids = entry.get("segment_ids") or []
        n += len(ids)
        if dry_run or not ids:
            continue
        for i in range(0, len(ids), 200):
            sb.table("transcript_segments").update({
                "speaker_name": entry["label"], "attribution_source": entry.get("previous_source") or "UNIDENTIFIED_DIARIZATION",
            }).in_("id", ids[i:i + 200]).eq("meeting_id", meeting_id).eq("attribution_source", PUBLIC_SOURCE).or_("is_verified.eq.false,is_verified.is.null").execute()
    return n


def name_meeting(sb, meeting_id: int, bank: VoiceBank, people: list[dict], *, dry_run: bool = False,
                 force: bool = False, withheld: dict | None = None, roles_dir: dict | None = None,
                 public_ctx: dict | None = None) -> dict:
    data = meeting_inputs(sb, meeting_id)
    meeting, rows = data["meeting"], data["rows"]
    meta = meeting.get("meta") or {}
    previous = meta.get("speaker_identity") or {}
    if previous.get("version") == si.IDENTITY_VERSION and not force:
        return {"meeting_id": meeting_id, "status": "current"}
    if not rows:
        return {"meeting_id": meeting_id, "status": "no_transcript"}

    # Evidence sees rows with their raw label, including rows named before (legacy or by us).
    ours = {i for e in (previous.get("labels") or {}).values() for i in (e.get("segment_ids") or [])}
    prev_label = {i: label for label, e in (previous.get("labels") or {}).items() for i in (e.get("segment_ids") or [])}
    ours_public = {i for e in (previous.get("public") or []) for i in (e.get("segment_ids") or [])}
    ours |= {i for e in (previous.get("turns") or []) for i in (e.get("segment_ids") or [])}
    prev_label.update({i: e["label"] for e in (previous.get("turns") or []) for i in (e.get("segment_ids") or [])})
    prev_label.update({i: e["label"] for e in (previous.get("public") or []) for i in (e.get("segment_ids") or [])})
    evidence_rows = []
    legacy = defaultdict(Counter)  # label -> person ids already named by an older method
    for r in rows:
        label = prev_label.get(r["id"]) or data["recovered"].get(r["id"]) or r["speaker_name"]
        evidence_rows.append({**r, "speaker_name": label})
        if r["person_id"] and r["id"] not in ours and si.is_diarized_label(label):
            legacy[label][r["person_id"]] += 1

    day = meeting.get("meeting_date")
    gone = gone_on(people, day)
    voice_rows = [x for x in bank.rows if x["meeting_id"] != meeting_id and x.get("person_id") not in gone]
    barred = voice_barred_on(people, day)
    public_turns = si.build_turns(evidence_rows) if public_ctx is not None else []
    public_resolved = (resolve_public_speakers(sb, meeting_id, data, public_turns, public_ctx, people, barred)
                       if public_ctx is not None else [])
    reserved, mixed_public_labels = reserve_public_segments(public_turns, public_resolved)
    result = si.identify_meeting(
        [r for r in evidence_rows if r["id"] not in reserved], [a for a in data["attendees"] if a["id"] not in gone],
        known_people=[p for p in people if p["id"] not in gone], minutes=data["minutes"], voice_barred=barred,
        mixed_public_labels=mixed_public_labels,
        chair_person_id=meeting.get("chair_person_id"), centroids=data["centroids"],
        fingerprints=voice_rows, meeting_id=meeting_id, motions=data["motions"],
        person_means=VoiceBank(voice_rows).reference_means() if voice_rows else None,
        roles=roles_for(roles_dir or {}, meeting.get("meeting_date")), items=data.get("items"),
    )
    labels = result["labels"]
    for entry in labels.values():  # belt and braces: nobody is named after their death
        if entry.get("person_id") in gone:
            entry["held"] = "died_before_meeting"
            entry.pop("person_id")
    hold_withheld(labels, {a["id"] for a in data["attendees"]}, withheld or {})
    for label, entry in labels.items():
        prior = legacy.get(label)
        if entry.get("person_id") and prior:
            top, _ = prior.most_common(1)[0]
            if top != entry["person_id"]:
                entry["held"] = "older_name_disagrees"
                entry.pop("person_id")

    # Rows to write: still anonymous diarization rows (or ours, when re-running).
    by_label = defaultdict(list)
    for r, er in zip(rows, evidence_rows):
        mine = r["id"] in ours
        if r["id"] in reserved or r.get("is_verified") or (r["person_id"] and not mine):
            continue
        if not mine and r["id"] not in ours_public and r.get("attribution_source") not in si.UNNAMED_SOURCES:
            continue
        by_label[er["speaker_name"]].append(r)

    reverted = _revert(sb, meeting_id, previous, dry_run) if previous.get("labels") else 0
    reverted += _revert_public(sb, meeting_id, previous, dry_run) if previous.get("public") else 0
    for e in previous.get("turns") or []:
        reverted += _revert(sb, meeting_id, {"labels": {e["label"]: e}}, dry_run)
    written, named_labels = 0, {}
    for label, entry in labels.items():
        pid = entry.get("person_id")
        if not pid:
            continue
        targets = by_label.get(label, [])
        ids = [r["id"] for r in targets]
        sources = Counter("UNIDENTIFIED_DIARIZATION" if r["id"] in ours else r["attribution_source"] for r in targets)
        named_labels[label] = {
            **{k: entry[k] for k in ("person_id", "name", "score", "share", "kinds", "on_roster", "voice", "seconds")
               if k in entry},
            "evidence": entry["evidence"][:6], "segment_ids": ids,
            "previous_source": sources.most_common(1)[0][0] if sources else "UNIDENTIFIED_DIARIZATION",
        }
        written += len(ids)
        if dry_run or not ids:
            continue
        for i in range(0, len(ids), 200):
            sb.table("transcript_segments").update({
                "person_id": pid, "speaker_name": entry["name"], "attribution_source": si.ATTRIBUTION_SOURCE,
            }).in_("id", ids[i:i + 200]).eq("meeting_id", meeting_id).is_("person_id", "null").execute()

    # Single turns of labels that hold several people (a presenter and the staff who answer later).
    by_id = {r["id"]: r for r in rows}
    turn_records, claimed = [], set()
    council = {p["id"] for p in people if p.get("is_councillor")}
    for sp in si.turn_names(result["turns"], labels, result["roster"], council):
        ids = [sid for j in sp["turns"] for sid in result["turns"][j].segment_ids
               if by_id.get(sid) and not by_id[sid].get("is_verified")
               and (sid in ours or (not by_id[sid].get("person_id") and by_id[sid].get("attribution_source") in si.UNNAMED_SOURCES))]
        if not ids:
            continue
        name = result["names"].get(sp["person_id"], str(sp["person_id"]))
        sources = Counter("UNIDENTIFIED_DIARIZATION" if i in ours else by_id[i]["attribution_source"] for i in ids)
        turn_records.append({"label": sp["label"], "person_id": sp["person_id"], "name": name, "kinds": sp["kinds"],
                             "quote": sp["quote"], "segment_ids": ids, "previous_source": sources.most_common(1)[0][0]})
        claimed.update(ids)
        written += len(ids)
        if dry_run:
            continue
        for i in range(0, len(ids), 200):
            sb.table("transcript_segments").update({
                "person_id": sp["person_id"], "speaker_name": name, "attribution_source": si.ATTRIBUTION_SOURCE,
            }).in_("id", ids[i:i + 200]).eq("meeting_id", meeting_id).is_("person_id", "null").execute()

    public, public_written = ([], 0)
    if public_ctx is not None:
        # _revert cleared our prior official assignments in the database. Mirror that in the snapshot.
        claimed_rows = [
            {**r, "person_id": None, "attribution_source": "UNIDENTIFIED_DIARIZATION"}
            if r["id"] in ours and r["attribution_source"] == si.ATTRIBUTION_SOURCE else r
            for r in rows if r["id"] not in claimed
        ]
        public, public_written = name_public_speakers(
            sb, meeting_id, public_turns, public_resolved, claimed_rows, set(named_labels), ours_public,
            reserved, dry_run=dry_run)
        written += public_written

    # Grow fingerprints from officials named here.
    exemplar_log, touched = {}, set()
    roster = {a["id"] for a in data["attendees"]}
    keyed = {si.label_number(k): v for k, v in (data["centroids"] or {}).items() if si.label_number(k) is not None}
    bank.drop_meeting(meeting_id)
    if not dry_run:
        sb.table("voice_exemplars").delete().eq("meeting_id", meeting_id).neq("source", "manual").execute()
    for label, entry in labels.items():
        pid, vec = entry.get("person_id"), keyed.get(si.label_number(label))
        if (not pid or vec is None or pid not in roster or label in mixed_public_labels
                or entry["seconds"] < si.FINGERPRINT_MIN_SECONDS):
            continue
        kinds = set(entry.get("kinds") or {})
        if kinds & TEXT_KINDS:
            source = "evidence"
        else:
            v = entry.get("voice") or {}
            if v.get("similarity", 0) < si.VOICE_EXEMPLAR_MIN_SIMILARITY or v.get("margin", 0) < si.VOICE_EXEMPLAR_MIN_MARGIN:
                exemplar_log[label] = {"added": False, "reason": "voice_match_not_strong_enough"}
                continue
            source = "voice"
        ok, info = bank.drift_check(pid, vec)
        exemplar_log[label] = {"added": ok, **info}
        if not ok:
            continue
        ex = {"person_id": pid, "meeting_id": meeting_id, "speaker_label": label, "embedding": [float(x) for x in vec],
              "source": source, "speech_seconds": entry["seconds"],
              "confidence": round(min(1.0, entry.get("score", 0) / 6), 3),
              "evidence": {"kinds": entry.get("kinds"), "voice": entry.get("voice")}}
        if not dry_run:
            sb.table("voice_exemplars").upsert(ex, on_conflict="meeting_id,speaker_label").execute()
        bank.add(ex)
        touched.add(pid)

    total = sum(max(0.0, (r["end_time"] or 0) - (r["start_time"] or 0)) for r in rows)
    # The meeting's lines as they stand after this run: named by an older method (kept), or named here.
    named_ids = {r["id"] for r in rows if (r["person_id"] or r.get("attribution_source") == PUBLIC_SOURCE)
                 and (r.get("is_verified") or (r["id"] not in ours and r["id"] not in ours_public))}
    named_ids |= {i for e in named_labels.values() for i in e["segment_ids"]}
    named_ids |= {i for e in public + turn_records for i in e["segment_ids"]}
    named_secs = sum(max(0.0, (r["end_time"] or 0) - (r["start_time"] or 0)) for r in rows if r["id"] in named_ids)
    held = {label: e["held"] for label, e in labels.items() if e.get("held")}
    record = {
        "version": si.IDENTITY_VERSION, "run_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "chair": result.get("chair"), "labels": named_labels, "held": held, "exemplars": exemplar_log,
        "unnamed_labels": sorted(l for l, e in labels.items() if not e.get("person_id")),
        "public": public, "turns": turn_records,
        # Share of the meeting's speech with a name (officials, single turns, residents and guests).
        "named_share": round(named_secs / total, 3) if total else None,
    }
    if not dry_run:
        fresh = sb.table("meetings").select("meta").eq("id", meeting_id).execute().data[0].get("meta") or {}
        fresh["speaker_identity"] = record
        sb.table("meetings").update({"meta": fresh}).eq("id", meeting_id).execute()
    return {"meeting_id": meeting_id, "status": "dry_run" if dry_run else "named", "labels_named": len(named_labels),
            "labels": len(labels), "rows_named": written, "rows_reverted": reverted, "held": held,
            "named_seconds_share": round(named_secs / total, 3) if total else 0.0, "touched_people": sorted(touched),
            "decisions": {l: (e["name"], e.get("kinds")) for l, e in named_labels.items()},
            "public": [(e["label"], e["display"] or e["key"], e["status"], e["basis"], len(e["segment_ids"])) for e in public],
            "turns": [(e["label"], e["name"], e["kinds"], len(e["segment_ids"])) for e in turn_records]}


# ── stage entry points ───────────────────────────────────────────────────


def stale_meetings(sb) -> list[int]:
    rows = _pages(lambda: sb.table("meetings").select("id, version:meta->speaker_identity->>version, has_transcript").order("id"))
    return [r["id"] for r in rows if r.get("has_transcript") and r.get("version") != si.IDENTITY_VERSION]


def name_meetings(sb, meeting_ids: list[int], *, dry_run: bool = False, force: bool = False, log=print) -> dict:
    bank = VoiceBank.load(sb, required=not dry_run)
    import_manual_fingerprints(sb, bank, dry_run)
    people = known_people(sb)
    withheld = withheld_people(sb, people)
    roles_dir = role_directory(people)
    public_ctx = public_context(sb)
    results, touched = [], set()
    for mid in meeting_ids:
        try:
            res = name_meeting(sb, mid, bank, people, dry_run=dry_run, force=force, withheld=withheld, roles_dir=roles_dir,
                               public_ctx=public_ctx)
        except Exception as e:  # one meeting failing shouldn't stop the rest
            log(f"  [!] speaker-names failed for meeting {mid}: {e}")
            results.append({"meeting_id": mid, "status": "error", "error": str(e)})
            continue
        results.append(res)
        touched.update(res.get("touched_people") or [])
        if res["status"] in ("named", "dry_run"):
            log(f"  [Speakers] meeting {mid}: {res['labels_named']}/{res['labels']} labels, {res['rows_named']} rows, "
                f"{res['named_seconds_share']:.0%} of speech" + (f", held {res['held']}" if res["held"] else ""))
    refreshed = refresh_fingerprints(sb, bank, touched, dry_run)
    return {"meetings": len(meeting_ids), "results": results, "fingerprints_refreshed": refreshed}


def rebuild_exemplars(sb, person_ids: list[int] | None, *, dry_run: bool = False, log=print) -> dict:
    """Drop non-manual exemplars (for ``person_ids`` or everyone) and re-derive them from the
    stored decisions that name the person with text evidence (never from voice-only names)."""
    bank = VoiceBank.load(sb)
    targets = set(person_ids) if person_ids else {r["person_id"] for r in bank.rows}
    meetings = _pages(lambda: sb.table("meetings").select("id, archive_path, meta->speaker_identity, meta->speaker_centroids").order("meeting_date").order("id"))
    if not dry_run:
        for pid in sorted(targets):
            sb.table("voice_exemplars").delete().eq("person_id", pid).neq("source", "manual").execute()
    bank.rows = [r for r in bank.rows if r["person_id"] not in targets or r["source"] == "manual"]
    added = rejected = 0
    for m in meetings:
        ident = m.get("speaker_identity") or {}
        cents = m.get("speaker_centroids") or (archive_transcript(m.get("archive_path")) or {}).get("speaker_centroids") or {}
        keyed = {si.label_number(k): v for k, v in cents.items() if si.label_number(k) is not None}
        for label, e in (ident.get("labels") or {}).items():
            pid = e.get("person_id")
            if (person_ids and pid not in targets) or not e.get("on_roster") or not (set(e.get("kinds") or {}) & TEXT_KINDS):
                continue
            vec = keyed.get(si.label_number(label))
            if vec is None or (e.get("seconds") or 0) < si.FINGERPRINT_MIN_SECONDS:
                continue
            ok, _ = bank.drift_check(pid, vec)
            if not ok:
                rejected += 1
                continue
            ex = {"person_id": pid, "meeting_id": m["id"], "speaker_label": label, "embedding": [float(x) for x in vec],
                  "source": "evidence", "speech_seconds": e.get("seconds"),
                  "confidence": round(min(1.0, (e.get("score") or 0) / 6), 3), "evidence": {"kinds": e.get("kinds"), "rebuilt": True}}
            if not dry_run:
                sb.table("voice_exemplars").upsert(ex, on_conflict="meeting_id,speaker_label").execute()
            bank.add(ex)
            added += 1
    refreshed = refresh_fingerprints(sb, bank, targets | {r["person_id"] for r in bank.rows}, dry_run)
    log(f"  [Voice] {'would add' if dry_run else 'added'} {added} exemplar(s), rejected {rejected} by drift check, "
        f"refreshed {refreshed} fingerprint(s)")
    return {"added": added, "rejected": rejected, "refreshed": refreshed}
