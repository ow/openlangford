import { recordingTimestamp } from "./recording-recap";

export interface RecordingPoint {
  title: string;
  text: string;
  seconds: number;
}

export interface RecordingBackground {
  title: string;
  text: string;
  sources: { label: string; href: string }[];
}

export interface RecordingContext {
  itemId: number;
  title: string;
  recordingUrl: string;
  intro?: string;
  points: RecordingPoint[];
  background?: RecordingBackground[];
}

/** Recordings explain a debate even after official minutes arrive; they never replace the vote record. */
export function recordingContext(meta: unknown, status?: string | null): RecordingContext | null {
  if (status?.toLowerCase() === "cancelled" || !meta || typeof meta !== "object") return null;
  const candidate = (meta as { recording_context?: unknown }).recording_context;
  if (!candidate || typeof candidate !== "object") return null;
  const { itemId, title, recordingUrl, points, background, intro } = candidate as RecordingContext;
  if (!Number.isSafeInteger(itemId) || itemId <= 0 || typeof title !== "string" || !title.trim() || title.length > 120
    || typeof recordingUrl !== "string" || !/^https:\/\/video\.isilive\.ca\/langford\/[a-z0-9_.-]+\.mp4$/i.test(recordingUrl)
    || !Array.isArray(points) || points.length < 1 || points.length > 8) return null;
  if (!points.every((point) => point && typeof point.title === "string" && !!point.title.trim() && point.title.length <= 120
    && typeof point.text === "string" && !!point.text.trim() && point.text.length <= 700
    && Number.isSafeInteger(point.seconds) && point.seconds >= 0 && point.seconds < 86400)) return null;
  if (new Set(points.map((point) => point.seconds)).size !== points.length) return null;

  const notes = Array.isArray(background) ? background.slice(0, 4).flatMap((note) => {
    if (!note || typeof note.title !== "string" || !note.title.trim() || note.title.length > 120
      || typeof note.text !== "string" || !note.text.trim() || note.text.length > 900
      || !Array.isArray(note.sources)) return [];
    const sources = note.sources.slice(0, 5).flatMap((source) => {
      if (!source || typeof source.label !== "string" || !source.label.trim() || source.label.length > 100
        || typeof source.href !== "string" || !source.href.startsWith("https://") || source.href.length > 1500) return [];
      try {
        const url = new URL(source.href);
        return url.username || url.password ? [] : [{ label: source.label, href: url.href }];
      } catch {
        return [];
      }
    });
    return sources.length > 0 ? [{ title: note.title, text: note.text, sources }] : [];
  }) : [];

  return {
    itemId, title, recordingUrl,
    ...(typeof intro === "string" && intro.trim() && intro.length <= 500 ? { intro } : {}),
    points: points.map(({ title, text, seconds }) => ({ title, text, seconds })),
    ...(notes.length ? { background: notes } : {}),
  };
}

export function contextTimestamp(context: RecordingContext, seconds: number): string {
  return recordingTimestamp(context, seconds);
}
