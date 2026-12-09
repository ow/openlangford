"""Attach a late official recording without reprocessing the meeting or its minutes."""
from __future__ import annotations

import logging
import re
from collections import Counter
from datetime import date, timedelta
from urllib.parse import quote

import requests
from bs4 import BeautifulSoup

from pipeline.scrapers.base import ScrapedMeeting

_CITY = "https://pub-langford.escribemeetings.com"
_PLAYER = f"{_CITY}/Players/ISIStandAlonePlayer.aspx"
_GUID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", re.I)
_FILENAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_. ()-]{0,199}\.mp4", re.I)
_TIMEOUT = 10
_MAX_PLAYER_BYTES = 256 * 1024
logger = logging.getLogger(__name__)


def _read_prefix(response, length: int) -> bytes:
    body = bytearray()
    for chunk in response.iter_content(chunk_size=min(length, 8192)):
        body.extend(chunk[:length - len(body)])
        if len(body) >= length:
            break
    return bytes(body)


def _verified_player(session, source_id: str) -> str | None:
    # Build both URLs from allowlisted components. Calendar/video links and redirects
    # are not trusted destinations. A parked player page can return 200 before upload.
    player = f"{_PLAYER}?Id={source_id}"
    with session.get(player, timeout=_TIMEOUT, allow_redirects=False, stream=True, verify=True) as response:
        if response.status_code != 200:
            return None
        body = _read_prefix(response, _MAX_PLAYER_BYTES + 1)
        if len(body) > _MAX_PLAYER_BYTES:
            return None
    players = BeautifulSoup(body, "html.parser").find_all("div", id="isi_player")
    if len(players) != 1 or players[0].get("data-client_id") != "langford":
        return None
    filename = players[0].get("data-file_name", "")
    if not _FILENAME.fullmatch(filename):
        return None
    with session.get(
        f"https://video.isilive.ca/langford/{quote(filename, safe='')}",
        headers={"Range": "bytes=0-31"},
        timeout=_TIMEOUT,
        allow_redirects=False,
        stream=True,
        verify=True,
    ) as media:
        if media.status_code != 206 or media.headers.get("Content-Type", "").split(";")[0] != "video/mp4":
            return None
        if not re.fullmatch(r"bytes 0-31/[1-9][0-9]*", media.headers.get("Content-Range", "")):
            return None
        prefix = _read_prefix(media, 32)
        if len(prefix) != 32 or prefix[4:8] != b"ftyp":
            return None
    return player


def attach_recent(
    supabase, archiver, meetings: list[ScrapedMeeting], today: date, *, lookback_days: int = 14,
) -> list[int]:
    """Attach verified Langford City recordings to existing, exactly linked elapsed meetings.

    Return IDs actually updated. Run on later sweeps if the City has not yet uploaded.
    No new rows, minute or transcript state, archive jobs, or notifications.
    """
    municipality = archiver.municipality
    scraper = archiver.scraper
    if municipality.slug != "langford" or getattr(scraper, "base_url", None) != _CITY:
        return []
    start = today - timedelta(days=min(lookback_days, 14))
    candidates: dict[str, ScrapedMeeting] = {}
    for meeting in meetings:
        source_id = meeting.source_id or ""
        if start <= meeting.date < today and _GUID.fullmatch(source_id):
            candidates[source_id.lower()] = meeting
    if not candidates:
        return []

    links = (
        supabase.table("source_meetings").select("source_id,ingested_meeting_id")
        .eq("municipality_id", municipality.id).eq("source_type", "escribe")
        .in_("source_id", list(candidates)).execute().data or []
    )
    targets = {row["ingested_meeting_id"] for row in links if row.get("ingested_meeting_id")}
    if not targets:
        return []
    rows = (
        supabase.table("meetings").select("id,meeting_date,type,status,video_url")
        .eq("municipality_id", municipality.id).in_("id", sorted(targets))
        .is_("video_url", "null").execute().data or []
    )
    # Verify uniqueness across all aliases (not just this sweep's calendar rows).
    aliases = (
        supabase.table("source_meetings").select("source_id,ingested_meeting_id")
        .eq("municipality_id", municipality.id).eq("source_type", "escribe")
        .in_("ingested_meeting_id", sorted(targets)).execute().data or []
    )
    counts = Counter(row["ingested_meeting_id"] for row in aliases)
    by_id = {row["id"]: row for row in rows}
    attached = []
    for link in links:
        meeting_id = link["ingested_meeting_id"]
        row = by_id.get(meeting_id)
        source = candidates[link["source_id"]]
        if (
            not row or counts[meeting_id] != 1 or row["video_url"] is not None
            or row["meeting_date"] != source.date.isoformat() or row["type"] != source.meeting_type
            or row["status"] == "Cancelled"
        ):
            continue
        try:
            player = _verified_player(scraper.session, link["source_id"])
        except (requests.RequestException, OSError) as error:
            logger.warning("Could not verify official video for meeting %s: %s", meeting_id, error)
            continue
        if not player:
            continue
        changed = (
            supabase.table("meetings").update({"video_url": player})
            .eq("municipality_id", municipality.id).eq("id", meeting_id)
            .eq("meeting_date", source.date.isoformat()).eq("type", source.meeting_type)
            .neq("status", "Cancelled").is_("video_url", "null").execute().data or []
        )
        if changed:
            attached.append(meeting_id)
    return attached
