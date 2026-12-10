import { isAllowedEscribeUrl } from "../services/video/catalog";

export const WATCH_SUFFIX = "/watch";

export type WatchCandidate = {
  meeting_date: string;
  status?: string | null;
  video_url?: string | null;
};

/** All Langford recordings currently use the City's HTTPS ISI archive player. */
export function watchRecordingUrl(meeting: WatchCandidate, today: string): string | null {
  const url = meeting.video_url;
  if (!url || !/^\d{4}-\d{2}-\d{2}/.test(meeting.meeting_date) ||
      meeting.meeting_date.slice(0, 10) > today ||
      /cancel|postpon/i.test(meeting.status || "") || !isAllowedEscribeUrl(url)) return null;
  const parsed = new URL(url);
  if (parsed.username || parsed.password || parsed.port ||
      parsed.pathname.toLowerCase() !== "/players/isistandaloneplayer.aspx" ||
      !parsed.searchParams.get("Id")) return null;
  return url;
}

export function watchToday(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Vancouver", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(now);
}

/** Only the resolver's stable, public raw MP4, never a signed URL or external redirect. */
export function watchMediaUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.origin === "https://video.isilive.ca" && !url.username && !url.password &&
      url.pathname.toLowerCase().endsWith(".mp4") && !url.search && !url.hash ? url.href : null;
  } catch {
    return null;
  }
}
