import { civicToday } from "../lib/council-terms";

type CalendarMeeting = { calendar_source_id?: number | null; calendar?: any; meeting_date: string; status?: string; has_agenda?: boolean; has_minutes?: boolean; has_transcript?: boolean; summary?: string; meta?: any };

export function officialScheduleUrl(meeting: CalendarMeeting): string | null {
  const calendar = meeting.calendar_source_id && (meeting.calendar ?? meeting.meta?.calendar);
  if (!calendar) return null;
  try {
    const source = new URL(calendar.source_url);
    return source.protocol === "https:" && ["langford.ca", "pub-langford.escribemeetings.com"].includes(source.hostname) ? source.href : null;
  } catch { return null; }
}

export function CalendarProvenance({ meeting, detail = false }: { meeting: CalendarMeeting; detail?: boolean }) {
  const calendar = meeting.calendar_source_id && (meeting.calendar ?? meeting.meta?.calendar);
  if (!calendar) return null;
  const content = meeting.has_agenda || meeting.has_minutes || meeting.has_transcript || meeting.summary;
  const datePassed = meeting.meeting_date < civicToday();
  const label = meeting.status === "Cancelled" ? "Cancelled" : content ? "Official calendar" : datePassed ? "Scheduled date passed; occurrence unconfirmed" : "Scheduled";
  const source = officialScheduleUrl(meeting);
  if (!source) return null;
  const scheduleOnly = detail && !meeting.has_agenda && !meeting.has_minutes && !meeting.has_transcript;
  const showMissing = !datePassed && meeting.status !== "Cancelled";
  const missingAgenda = showMissing && !meeting.has_agenda;
  const missingDetails = !showMissing ? null : !calendar.start_time && missingAgenda
    ? "Time and agenda not yet published"
    : !calendar.start_time ? "Time not yet published"
    : missingAgenda ? "Agenda not yet published" : null;
  return <p className="mt-2 text-xs leading-relaxed text-zinc-500">
    {scheduleOnly && <>{label} · </>}
    <a href={source} target="_blank" rel="noopener noreferrer" aria-label={scheduleOnly ? "Official schedule (opens in new tab)" : `${label} — official source (opens in new tab)`} className="font-semibold underline underline-offset-2 hover:text-brand-700">{scheduleOnly ? "Official schedule" : label}</a>
    {calendar.start_time && ` · ${calendar.start_time} (Langford time)`}
    {missingDetails && ` · ${missingDetails}`}
  </p>;
}
