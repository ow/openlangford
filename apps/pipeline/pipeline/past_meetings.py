"""Bounded handoff from the Langford agenda watch to the archive ingester."""

from dataclasses import replace
from datetime import datetime, timedelta, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import parse_qs, urljoin, urlsplit

from pipeline.ingestion.late_attendance import (
    PUBLIC_PORTAL,
    official_html_url,
    official_minutes_section,
)
from pipeline.ops import source_document_status
from pipeline.upcoming_agendas import _sidecar_url

JOB_TYPE = "reconcile_past_meeting"
LOOKBACK_DAYS = 14
MAX_PROBES = 4
MAX_FAILURES = 3
RETRY_DELAY = timedelta(hours=6)


def needs_intake(meeting, row, today):
    return (
        today - timedelta(days=LOOKBACK_DAYS) <= meeting.date < today
        and source_document_status(meeting, "discovered") == "discovered"
        and row.get("status") not in {"Cancelled", "Canceled", "Postponed"}
        and (row.get("status") == "Planned" or not row.get("has_minutes"))
    )


def minutes_only(meeting, scraper):
    """Only PostMinutes links for the supplied portal record."""
    raw = (meeting.meta or {}).get("escribe_meeting") or {}
    html = official_html_url(scraper.base_url, raw) if raw.get("Id") == meeting.source_id else None

    def exact_post_minutes_link(doc, link):
        parts = urlsplit(doc.url)
        return (
            link.get("Type") == "PostMinutes"
            and link.get("Url")
            and doc.url == urljoin(scraper.base_url + "/", link["Url"])
            and parts.path.lower() == "/filestream.ashx"
            and any(key.lower() == "documentid" and values[0].isdigit()
                    for key, values in parse_qs(parts.query).items())
        )

    pdfs = [
        doc for doc in meeting.documents
        if doc.category == "Minutes" and doc.url == meeting.minutes_url
        and urlsplit(doc.url).scheme == "https"
        and urlsplit(doc.url).netloc == PUBLIC_PORTAL
        and raw.get("Id") == meeting.source_id
        and any(exact_post_minutes_link(doc, link) for link in raw.get("MeetingLinks") or [])
    ]
    return replace(
        meeting, video_url=None, documents=pdfs,
        minutes_url=pdfs[0].url if pdfs else None,
        meta={"escribe_meeting": {**raw, "MeetingLinks": (
            [{"Type": "PostMinutes", "Format": "html", "Url": html}] if html else []
        )}},
    )


def verified_minutes(paths, meeting, scraper):
    """Require exact dated HTML or a readable, advertised official PDF."""
    urls = {doc.url for doc in meeting.documents}
    raw = meeting.meta["escribe_meeting"]
    html_url = official_html_url(scraper.base_url, raw)
    for path in paths:
        path = Path(path)
        if path.parent.name != "Minutes":
            continue
        origin = _sidecar_url(str(path))
        if path.suffix.lower() == ".pdf" and origin in urls and scraper._valid_pdf(str(path)):
            return True
        if path.suffix.lower() == ".html" and html_url and origin == html_url:
            section = official_minutes_section(path.read_bytes(), meeting.date)
            if section and len(section.get_text(" ", strip=True)) >= 100:
                return True
    return False


def job_pending(jobs, now):
    """Never duplicate active work; cap failed attempts and space retries."""
    if any(job["status"] in {"queued", "running"} for job in jobs):
        return True
    attempts = [job for job in jobs if job["job_type"] == JOB_TYPE]
    if any(job["status"] == "succeeded" for job in attempts):
        return True
    failures = [job for job in attempts if job["status"] == "failed"]
    if len(failures) >= MAX_FAILURES:
        return True
    for job in failures:
        finished = job.get("finished_at")
        if finished and now - datetime.fromisoformat(finished) < RETRY_DELAY:
            return True
    return False


def enqueue_recent(supabase, archiver, meetings, today):
    """Only known calendar meetings, at most one verified handoff per watch."""
    municipality = archiver.municipality
    scraper = archiver.scraper
    count = 0
    recent_listings = {}
    for meeting in sorted(meetings, key=lambda m: (m.date, m.source_id or "")):
        if not meeting.source_id or not needs_intake(meeting, {}, today):
            continue
        source = (supabase.table("source_meetings").select("id,ingested_meeting_id,status")
                  .eq("municipality_id", municipality.id).eq("source_type", "escribe")
                  .eq("source_id", meeting.source_id).limit(1).execute().data or [])
        if not source or not source[0].get("ingested_meeting_id"):
            continue
        source = source[0]
        if source["status"] in {"cancelled", "postponed"}:
            continue
        row = (supabase.table("meetings").select("id,status,has_minutes,meeting_date,type")
               .eq("municipality_id", municipality.id).eq("id", source["ingested_meeting_id"])
               .limit(1).execute().data or [])
        if (not row or row[0]["status"] in {"Cancelled", "Canceled", "Postponed"}
                or row[0]["meeting_date"] != meeting.date.isoformat() or row[0]["type"] != meeting.meeting_type):
            continue
        aliases = (supabase.table("source_meetings").select("id")
                   .eq("municipality_id", municipality.id).eq("source_type", "escribe")
                   .eq("ingested_meeting_id", row[0]["id"]).limit(2).execute().data or [])
        if len(aliases) != 1 or aliases[0]["id"] != source["id"]:
            continue
        jobs = (supabase.table("pipeline_jobs").select("job_type,status,finished_at")
                .eq("municipality_id", municipality.id)
                .contains("args", {"source_meeting_id": source["id"]})
                .order("id", desc=True).limit(25).execute().data or [])
        if job_pending(jobs, datetime.now(timezone.utc)):
            continue
        retry = any(job["job_type"] == JOB_TYPE and job["status"] == "failed" for job in jobs)
        if not retry and not needs_intake(meeting, row[0], today):
            continue
        probe = minutes_only(meeting, scraper)
        if not probe.documents and not probe.meta["escribe_meeting"]["MeetingLinks"]:
            # Some minutes appear on PastMeetings before the calendar JSON.
            # Probe only the first page per known kind, never historical paging.
            kind = (meeting.meta.get("escribe_meeting") or {}).get("MeetingType")
            if not kind or kind not in scraper.meeting_types:
                continue
            if kind not in recent_listings:
                if len(recent_listings) >= MAX_PROBES:
                    continue
                try:
                    recent_listings[kind] = {r["Id"]: r for r in
                                             scraper._fetch_meetings_for_type(kind, max_pages=1)
                                             if r.get("Id")}
                except Exception as exc:
                    print(f"  [past] {kind} listings unavailable: {exc}")
                    recent_listings[kind] = {}
            raw = recent_listings[kind].get(meeting.source_id)
            if not raw or scraper._parse_meeting_date(raw) != meeting.date:
                continue
            from_listing = scraper._scraped_meeting(raw, meeting.date, kind)
            probe = minutes_only(from_listing, scraper)
            if not probe.documents and not probe.meta["escribe_meeting"]["MeetingLinks"]:
                continue
            if not from_listing.agenda_url and meeting.agenda_url:
                continue  # Do not overwrite the canonical source's existing agenda record.
            meeting = from_listing
        count += 1
        with TemporaryDirectory(prefix="langford-minutes-") as folder:
            paths = scraper.download_documents(probe, folder)
            if not verified_minutes(paths, probe, scraper):
                print(f"  [past] {meeting.date} {meeting.title}: waiting for readable official minutes")
                if count >= MAX_PROBES:
                    break
                continue
        archiver._record_source_meetings([meeting])
        supabase.table("pipeline_jobs").insert({
            "municipality_id": municipality.id, "job_type": JOB_TYPE,
            "args": {"source_meeting_id": source["id"], **({"retry": True} if retry else {})},
        }).execute()
        print(f"  [past] {meeting.date} {meeting.title}: official minutes verified; queued intake")
        return 1
    return 0
