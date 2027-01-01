"""Recover late Langford minutes and roll calls without re-ingesting motions or transcripts."""
from datetime import timedelta
from hashlib import sha256
import json
import re
from urllib.parse import parse_qs, urljoin, urlparse

from bs4 import BeautifulSoup

from .recovered_minutes import extract_dates, match_heading, parse_heading, target_kinds
from .roster_attendance import attendance_from_text
from .minutes_roster import first_page_text


LOOKBACK_DAYS = 42
PUBLIC_PORTAL = "pub-langford.escribemeetings.com"


def official_html_url(base, raw):
    """Only the same meeting's official PostMinutes HTML, never its agenda."""
    for link in raw.get("MeetingLinks") or []:
        if link.get("Type") != "PostMinutes" or link.get("Format", "").lower() != "html":
            continue
        url = urljoin(base + "/", link.get("Url") or "")
        parts = urlparse(url)
        query = {key.lower(): val for key, val in parse_qs(parts.query).items()}
        if (parts.scheme == "https" and parts.netloc == PUBLIC_PORTAL
                and parts.path.lower() == "/meeting.aspx"
                and query.get("agenda") == ["PostMinutes"]
                and query.get("id") == [raw["Id"]]):
            return url
    return None


def official_minutes_section(content, day):
    """Accept only the published minutes body with an exact meeting date."""
    soup = BeautifulSoup(content, "html.parser")
    section = soup.select_one("section.Agenda")
    header = section.select_one("header.AgendaHeader") if section else None
    title = header.select_one(".AgendaHeaderTitle") if header else None
    details = header.select_one(".AgendaHeaderDetails") if header else None
    if (not title or not details or "minutes" not in title.get_text().lower()
            or set(extract_dates(details.get_text(" ", strip=True))) != {day}
            or not section.select_one(".AgendaItemContainer")):
        return None
    return section


def html_roster(content, day):
    """Use a typed attendance table from the exact official meeting."""
    section = official_minutes_section(content, day)
    if section is None:
        return None
    table = section.select_one("header.AgendaHeader .AgendaHeaderAttendanceTable")
    if not table:
        return None
    details = section.select_one("header.AgendaHeader .AgendaHeaderDetails")
    parts = [details.get_text(" ", strip=True)]
    for row in table.find_all("div", recursive=False):
        label, value = row.select_one(".Label"), row.select_one(".Value")
        if not label or not value:
            continue
        key = label.get_text(" ", strip=True).upper().rstrip(":")
        if key in ("PRESENT", "ABSENT", "REGRETS"):
            parts.append(key + ":")
            parts.extend(item.get_text(" ", strip=True) for item in value.select("li"))
    return "\n".join(parts)


def save_official_minutes(supabase, meeting, municipality_id, url, content, day):
    """Publish the City-hosted HTML as-is by reference, retaining searchable text."""
    from .letter_privacy import scrub_emails

    section = official_minutes_section(content, day)
    if section is None:
        return False
    text = scrub_emails(section.get_text("\n", strip=True).replace("\x00", ""))
    if len(text) < 100:
        return False
    mid = meeting["id"]
    matching = (supabase.table("documents").select("id,file_path").eq("meeting_id", mid)
                .eq("category", "Minutes").execute().data)
    if any(row["file_path"] != "Minutes/Minutes.html" for row in matching):
        return False
    supabase.table("documents").upsert({
        "meeting_id": mid, "municipality_id": municipality_id, "title": "Official Council Minutes (HTML)",
        "category": "Minutes", "source_url": url, "file_path": "Minutes/Minutes.html",
        "file_hash": sha256(content).hexdigest(), "full_text": text, "page_count": None,
    }, on_conflict="meeting_id,file_path", ignore_duplicates=True).execute()
    (supabase.table("meetings").update({"has_minutes": True, "minutes_url": url})
     .eq("id", mid).eq("meeting_date", day.isoformat())
     .eq("has_minutes", meeting["has_minutes"]).execute())
    return True


def embedded_roster(packet, excerpt, meeting, day):
    """A page boundary in stored native text plus an exact date/type match; no AI roster."""
    page, count = excerpt.get("page_start"), packet.get("page_count")
    if not isinstance(page, int) or not isinstance(count, int) or not 1 < page <= count:
        return None
    text = packet.get("full_text") or ""
    # This agenda encoding prints a packet footer on the native pages. Fail
    # closed if the boundaries are unavailable, missing, or repeated.
    start = re.compile(rf"(?m)^\s*Page {page - 1} of {count}\s*$")
    end = re.compile(rf"(?m)^\s*Page {page} of {count}\s*$")
    before, after = list(start.finditer(text)), list(end.finditer(text))
    if len(before) != 1 or len(after) != 1 or before[0].end() >= after[0].start():
        return None
    native = text[before[0].end():after[0].start()].strip()
    lines = [line.strip() for line in native.splitlines() if line.strip()]
    title = next((line for line in lines[:4] if "minutes" in line.lower()), "")
    heading = parse_heading(title, "\n".join(lines[:5]))
    if match_heading(heading, day, target_kinds(meeting["type"], meeting["title"])) != "high":
        return None
    # Match the date in the native page header itself, not only the excerpt title.
    if set(extract_dates("\n".join(lines[:5]))) != {day}:
        return None
    return native


def _agenda_index(scraper, url, later, cache):
    """Re-read the official agenda: revisions can change document IDs without changing filenames."""
    from .escribe_attachments import parse_agenda_attachments

    parts = urlparse(url)
    source_id = (later.get("calendar") or {}).get("source_id", "")
    query = {k.lower(): v for k, v in parse_qs(parts.query).items()}
    if (parts.scheme != "https" or parts.netloc != PUBLIC_PORTAL or parts.path.lower() != "/meeting.aspx"
            or not re.fullmatch(r"[a-fA-F0-9-]{36}", source_id or "")
            or query.get("id") != [source_id] or query.get("agenda") != ["Agenda"]):
        return []
    if url not in cache and len(cache) < 4:
        cache[url] = []
        response = scraper.session.get(url, timeout=15, allow_redirects=False)
        if response.status_code == 200:
            soup = BeautifulSoup(response.content, "html.parser")
            header = soup.select_one("section.Agenda header.AgendaHeader")
            details = header and header.select_one(".AgendaHeaderDetails")
            title = header and header.select_one(".AgendaHeaderTitle")
            if (title and re.fullmatch(r"(?:Regular |Special )?Council Agenda", title.get_text(" ", strip=True), re.I)
                    and details and {d.isoformat() for d in extract_dates(details.get_text(" ", strip=True))}
                    == {later["meeting_date"]}):
                cache[url] = parse_agenda_attachments(response.content)
    return cache.get(url, [])


def _attached_roster(scraper, packets, meetings, target, day, members, cache):
    """Only a unique, dated Council minutes PDF linked from a later official Council agenda."""
    from tempfile import NamedTemporaryFile
    from .escribe_attachments import AttachmentFetcher

    kinds = target_kinds(target["type"], target["title"])
    if len(kinds) != 1 or sum(
        m["meeting_date"] == day.isoformat() and bool(target_kinds(m["type"], m["title"]) & kinds)
        for m in meetings.values()
    ) != 1:
        return []
    matches = {}
    for packet in sorted(packets, key=lambda p: meetings[p["meeting_id"]]["meeting_date"]):
        later = meetings[packet["meeting_id"]]
        if later["meeting_date"] <= day.isoformat():
            continue
        url = packet.get("source_url") or ""
        for att in _agenda_index(scraper, url, later, cache):
            if re.fullmatch(rf"{day:%Y%m%d}\s*-\s*(?:(?:SP|Special|Regular) )?Council Minutes\.pdf", att.filename, re.I):
                matches[att.doc_id] = url
    if len(matches) != 1:
        return []
    doc_id, url = next(iter(matches.items()))
    base = f"https://{PUBLIC_PORTAL}"
    with AttachmentFetcher(base) as fetcher:
        fetcher.open_meeting(url)
        pdf = fetcher.fetch_pdf(doc_id)
    if not pdf.startswith(b"%PDF-") or len(pdf) > 16 * 1024 * 1024:
        return []
    with NamedTemporaryFile(suffix=".pdf") as file:
        file.write(pdf)
        file.flush()
        text = first_page_text(file.name)
    lines = [line.strip() for line in text.splitlines() if line.strip()][:5]
    title = next((line for line in lines if "minutes" in line.lower()), "")
    header = "\n".join(lines)
    if (not re.fullmatch(r"(?:Special |Regular )?Council Minutes", title, re.I)
            or set(extract_dates(header)) != {day}
            or match_heading(parse_heading(title, header), day, kinds) != "high"):
        return []
    result = attendance_from_text(
        members, target["id"], day.isoformat(), text, f"{base}/filestream.ashx?DocumentId={doc_id}",
        sha256(pdf).hexdigest(), method="original_minutes_attendance",
        review="Named roll on page one of the City's minutes PDF attached to a later Council agenda",
    )
    return result["records"]


def verified(row, mid, day):
    try:
        notes = json.loads(row.get("notes") or "null") or {}
        method = notes.get("method")
        proof = (
            method in ("original_roster", "original_minutes_attendance")
            and re.fullmatch(r"[a-f0-9]{64}", notes.get("source_sha256") or "")
            and type(notes.get("source_page")) is int and notes["source_page"] > 0
        ) or (
            method == "video_self_identification" and notes.get("state") == "present"
            and type(notes.get("transcript_segment_id")) is int and notes["transcript_segment_id"] > 0
            and type(notes.get("source_seconds")) is int and notes["source_seconds"] >= 0
        )
        return (proof and notes.get("schema") == "council-attendance/v1"
                and notes.get("meeting_id") == mid and notes.get("person_id") == row["person_id"]
                and notes.get("local_date") == day and notes.get("state") in ("present", "absent")
                and notes.get("source_url", "").startswith("https://")
                and bool(notes.get("source_quote", "").strip()))
    except (ValueError, AttributeError, TypeError):
        return False


def write_missing(supabase, meeting_id, records, current):
    """Only fill missing/legacy rows. CAS prevents overwriting concurrent evidence."""
    pending = []
    for rec in records:
        row = current.get(rec["person_id"])
        if row is None:
            pending.append({"meeting_id": meeting_id, **rec})
        elif row.get("notes") not in (None, ""):
            # Existing notes may be a manual decision, even if unfamiliar.
            continue
        else:
            update = (supabase.table("attendance").update(rec).eq("meeting_id", meeting_id)
                      .eq("person_id", rec["person_id"]))
            update.is_("notes", "null").execute() if row.get("notes") is None else update.eq("notes", "").execute()
    if pending:
        supabase.table("attendance").upsert(
            pending, on_conflict="meeting_id,person_id", ignore_duplicates=True,
        ).execute()


def reconcile_recent(supabase, scraper, municipality_id, today):
    """Bounded pass over verified source IDs and known recent Council meetings only."""
    from datetime import date

    orgs = (supabase.table("organizations").select("id").eq("municipality_id", municipality_id)
            .eq("classification", "Council").execute().data)
    if len(orgs) != 1:
        return
    org = orgs[0]["id"]
    meetings = (supabase.table("meetings").select("id,title,type,meeting_date,status,has_minutes,calendar:meta->calendar")
                .eq("organization_id", org).gte("meeting_date", (today - timedelta(days=LOOKBACK_DAYS)).isoformat())
                .lt("meeting_date", today.isoformat()).order("meeting_date", desc=True).limit(48).execute().data)
    meetings = [m for m in meetings if str(m["status"]).lower() not in ("canceled", "cancelled")]
    if not meetings:
        return
    ids = [m["id"] for m in meetings]
    minutes_docs = (supabase.table("documents").select("meeting_id").in_("meeting_id", ids)
                    .eq("category", "Minutes").execute().data)
    minutes_ids = {row["meeting_id"] for row in minutes_docs}
    memberships = (supabase.table("memberships").select("person_id,start_date,end_date,people(name)")
                   .eq("organization_id", org).execute().data)
    saved = (supabase.table("attendance").select("meeting_id,person_id,notes").in_("meeting_id", ids).execute().data)
    current = {}
    for rec in saved:
        current.setdefault(rec["meeting_id"], {})[rec["person_id"]] = rec
    missing = []
    for m in meetings:
        day, mid = m["meeting_date"], m["id"]
        rows = current.get(mid, {})
        people = [{"person_id": x["person_id"], "name": x["people"]["name"]} for x in memberships
                  if x.get("people") and (not x["start_date"] or x["start_date"] <= day)
                  and (not x["end_date"] or day <= x["end_date"])
                  and not verified(rows.get(x["person_id"], {}), mid, day)]
        needs_minutes = mid not in minutes_ids or m.get("has_minutes") is False
        if people or needs_minutes:
            missing.append((m, list({p["person_id"]: p for p in people}.values()), needs_minutes))
    if not missing:
        return
    raw = {}
    for kind in ("Council Meeting", "Special Council Meeting", "Special Inaugural Council Meeting"):
        try:
            for entry in scraper._fetch_meetings_for_type(kind, max_pages=1):
                if entry.get("Id"):
                    raw.setdefault(entry["Id"], entry)
        except Exception as exc:
            print(f"  [attendance] {kind} listing unavailable: {exc}")

    # The prior minutes can be published only as part of a later agenda.
    # Search known, later Council packets only, never arbitrary attachments.
    packets = (supabase.table("documents").select("id,meeting_id,source_url,file_hash,page_count")
               .in_("meeting_id", ids).eq("category", "Agenda").limit(48).execute().data)
    by_id = {p["id"]: p for p in packets}
    dates = {m["id"]: m["meeting_date"] for m in meetings}
    excerpts = ((supabase.table("extracted_documents").select("document_id,title,page_start")
                 .in_("document_id", list(by_id)).eq("document_type", "minutes").limit(150).execute().data)
                if by_id else [])
    agenda_cache = {}
    meetings_by_id = {m["id"]: m for m in meetings}
    for m, members, needs_minutes in missing:
        mid, day = m["id"], m["meeting_date"]
        try:
            info = raw.get((m.get("calendar") or {}).get("source_id"))
            url = official_html_url(scraper.base_url, info) if info and scraper._parse_meeting_date(info) == date.fromisoformat(day) else None
            records = {}
            if url:
                try:
                    response = scraper.session.get(url, timeout=15, allow_redirects=False)
                    response.raise_for_status()
                    file_day = date.fromisoformat(day)
                    if response.status_code == 200 and needs_minutes:
                        if save_official_minutes(supabase, m, municipality_id, url, response.content, file_day):
                            print(f"  [minutes] meeting {mid}: saved official HTML")
                    text = html_roster(response.content, file_day) if response.status_code == 200 and members else None
                    if text:
                        result = attendance_from_text(members, mid, day, text, url, sha256(response.content).hexdigest(),
                                                      method="original_minutes_attendance", review="Official eSCRIBE minutes HTML, named attendance header (unpaginated)")
                        records.update({r["person_id"]: r for r in result["records"]})
                except Exception as exc:
                    print(f"  [attendance] meeting {mid}: official minutes unavailable: {exc}")
            if len(records) < len(members):
                for e in sorted(excerpts, key=lambda x: dates[by_id[x["document_id"]]["meeting_id"]]):
                    packet = by_id[e["document_id"]]
                    if dates[packet["meeting_id"]] <= day:
                        continue
                    heading = parse_heading(e["title"])
                    if not heading or match_heading(heading, date.fromisoformat(day), target_kinds(m["type"], m["title"])) == "low":
                        continue
                    src = urlparse(packet.get("source_url") or "")
                    if src.scheme != "https" or src.netloc != PUBLIC_PORTAL:
                        continue
                    if "full_text" not in packet:
                        doc = supabase.table("documents").select("full_text").eq("id", packet["id"]).single().execute().data
                        packet["full_text"] = doc.get("full_text")
                    native = embedded_roster(packet, e, m, date.fromisoformat(day))
                    if not native:
                        continue
                    result = attendance_from_text(members, mid, day, native, packet["source_url"] + f"#page={e['page_start']}",
                                                  packet["file_hash"], page=e["page_start"], method="original_minutes_attendance",
                                                  review="City minutes in a later agenda packet; source page and meeting date verified")
                    for r in result["records"]:
                        records.setdefault(r["person_id"], r)
            # HTML agendas can link to the previous minutes as a separate PDF, not embedded pages.
            remaining = [p for p in members if p["person_id"] not in records
                         and not current.get(mid, {}).get(p["person_id"], {}).get("notes")]
            if remaining:
                try:
                    for row in _attached_roster(scraper, packets, meetings_by_id, m, date.fromisoformat(day),
                                                remaining, agenda_cache):
                        records[row["person_id"]] = row
                except Exception as exc:
                    print(f"  [attendance] meeting {mid}: minutes attachment unavailable: {exc}")
            if records:
                write_missing(supabase, mid, records.values(), current.get(mid, {}))
                print(f"  [attendance] meeting {mid}: reconciled {len(records)} roster entries")
        except Exception as exc:
            print(f"  [attendance] meeting {mid} not reconciled: {exc}")
