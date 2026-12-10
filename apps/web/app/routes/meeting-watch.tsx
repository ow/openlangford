import { ArrowLeft, ExternalLink } from "lucide-react";
import { Link, data, redirect } from "react-router";
import type { Route } from "./+types/meeting-watch";
import { PRIVATE } from "../lib/cache-policy";
import { rewriteImageUrl } from "../lib/image-url";
import { loaderFailure, throwIfFailed, unavailable } from "../lib/loader-errors";
import { WATCH_SUFFIX, watchMediaUrl, watchRecordingUrl, watchToday } from "../lib/meeting-watch";
import { ogImageUrl } from "../lib/og";
import { pageMeta, recordDate } from "../lib/page-meta";
import { meetingPath } from "../lib/paths";
import { PUBLIC_MEETING_FILTER } from "../lib/public-meetings";
import { SITE_NAME } from "../lib/site-name";
import { resolveSlugParam } from "../lib/slug-params.server";
import { breadcrumbList, jsonLd, meetingVideo } from "../lib/structured-data";
import { getSupabaseAdminClient } from "../lib/supabase.server";
import { getMunicipality } from "../services/municipality";
import { escribeIsiProvider } from "../services/video/escribe-isi.server";

function notFound() {
  return new Response("Recording Not Found", { status: 404, headers: { "Cache-Control": PRIVATE } });
}

export async function loader({ params, request }: Route.LoaderArgs) {
  try {
    const supabase = getSupabaseAdminClient();
    const [resolved, municipality] = await Promise.all([
      resolveSlugParam(supabase, "meetings", params.id, request, (row) => meetingPath(row, WATCH_SUFFIX),
        "Recording Not Found", { redirectLegacy: false }),
      getMunicipality(supabase),
    ]);
    const [row, hidden] = await Promise.all([
      supabase.from("meetings")
        .select("id, slug, title, meeting_date, status, video_url, video_duration_seconds, poster_url:meta->poster->>url")
        .eq("id", resolved.id).eq("municipality_id", municipality.id).or(PUBLIC_MEETING_FILTER).maybeSingle(),
      supabase.rpc("page_hidden", { p_table: "meetings", p_id: resolved.id }),
    ]);
    throwIfFailed(row.error);
    throwIfFailed(hidden.error);
    if (!row.data || hidden.data === true) throw notFound();
    const meeting = row.data;
    const officialUrl = watchRecordingUrl(meeting, watchToday());
    if (!officialUrl) throw notFound();
    const path = meetingPath(meeting, WATCH_SUFFIX);
    if (params.id !== (meeting.slug || String(meeting.id))) {
      throw redirect(path + new URL(request.url).search, { status: 301, headers: { "Cache-Control": PRIVATE } });
    }

    // SSR a real player with a stable file URL. The existing recap player
    // resolves media client-side, leaving an empty src in the initial HTML.
    const source = await escribeIsiProvider.resolveSource(officialUrl, { signal: AbortSignal.timeout(6_000) });
    const mediaUrl = watchMediaUrl(source?.url);
    if (!mediaUrl) throw unavailable();
    const date = recordDate(meeting.meeting_date);
    const poster = rewriteImageUrl(meeting.poster_url) || ogImageUrl(meeting.title, { subtitle: date, type: "meeting" });
    return data({
      title: meeting.title, date, meetingDate: meeting.meeting_date,
      durationSeconds: meeting.video_duration_seconds,
      path, recapPath: meetingPath(meeting), officialUrl, mediaUrl, poster,
    }, { headers: { "Cache-Control": PRIVATE } });
  } catch (error) {
    throw loaderFailure(error, "Recording Not Found");
  }
}

export const headers: Route.HeadersFunction = ({ loaderHeaders }) => loaderHeaders;

export const meta: Route.MetaFunction = ({ data: watch }) => {
  if (!watch) return [{ title: `Recording | ${SITE_NAME}` }];
  const name = `Watch: ${watch.title} — ${watch.date}`;
  const description = `Watch the full City of Langford recording of ${watch.title} on ${watch.date}.`;
  const video = meetingVideo({
    title: watch.title, meeting_date: watch.meetingDate, video_url: watch.officialUrl,
  }, watch.path, {
    description, thumbnailUrl: watch.poster, durationSeconds: watch.durationSeconds,
    contentUrl: watch.mediaUrl, recordedAtPath: watch.recapPath,
  });
  return [
    ...pageMeta(name, description, watch.path, "video.other"),
    jsonLd(
      ...(video ? [video] : []),
      breadcrumbList([["Meetings", "/meetings"], [`${watch.title} — ${watch.date}`, watch.recapPath], ["Watch recording", watch.path]]),
    ),
  ];
};

export default function MeetingWatch({ loaderData: watch }: Route.ComponentProps) {
  return (
    <div className="mx-auto max-w-5xl px-4 pb-12 pt-5 sm:px-6 sm:pt-8">
      <Link to={watch.recapPath} className="inline-flex items-center gap-1.5 text-sm font-medium text-brand-700 hover:underline">
        <ArrowLeft className="size-4" aria-hidden="true" /> Back to meeting recap
      </Link>
      <header className="mb-4 mt-4">
        <p className="text-sm font-medium text-zinc-600">Full meeting recording</p>
        <h1 className="mt-1 text-2xl font-bold tracking-tight text-zinc-950 sm:text-4xl">{watch.title}</h1>
        <p className="mt-1 text-sm text-zinc-600">{watch.date}</p>
      </header>
      <video
        key={watch.mediaUrl}
        aria-label={`${watch.title}, ${watch.date}`}
        className="aspect-video w-full rounded-xl bg-black shadow-sm"
        src={watch.mediaUrl}
        poster={watch.poster}
        controls
        playsInline
        preload="none"
      />
      <div className="mt-4 flex flex-wrap items-center justify-between gap-x-5 gap-y-2 text-sm">
        <p className="text-zinc-600">Recording provided by the City of Langford.</p>
        <a href={watch.officialUrl} className="inline-flex items-center gap-1.5 font-medium text-brand-700 hover:underline">
          Open official player <ExternalLink className="size-3.5" aria-hidden="true" />
        </a>
      </div>
    </div>
  );
}
