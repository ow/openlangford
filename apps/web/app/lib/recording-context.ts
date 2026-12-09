import { recordingTimestamp } from "./recording-recap";

export interface RecordingPoint {
  title: string;
  text: string;
  seconds: number;
}

export interface RecordingContext {
  itemId: number;
  title: string;
  recordingUrl: string;
  points: RecordingPoint[];
}

/** Recordings explain a debate even after official minutes arrive; they never replace the vote record. */
export function recordingContext(meta: unknown, status?: string | null): RecordingContext | null {
  if (status?.toLowerCase() === "cancelled" || !meta || typeof meta !== "object") return null;
  const candidate = (meta as { recording_context?: unknown }).recording_context;
  if (!candidate || typeof candidate !== "object") return null;
  const { itemId, title, recordingUrl, points } = candidate as RecordingContext;
  if (!Number.isSafeInteger(itemId) || itemId <= 0 || typeof title !== "string" || !title.trim() || title.length > 120
    || typeof recordingUrl !== "string" || !/^https:\/\/video\.isilive\.ca\/langford\/[a-z0-9_.-]+\.mp4$/i.test(recordingUrl)
    || !Array.isArray(points) || points.length < 1 || points.length > 8) return null;
  if (!points.every((point) => point && typeof point.title === "string" && !!point.title.trim() && point.title.length <= 120
    && typeof point.text === "string" && !!point.text.trim() && point.text.length <= 700
    && Number.isSafeInteger(point.seconds) && point.seconds >= 0 && point.seconds < 86400)) return null;
  if (new Set(points.map((point) => point.seconds)).size !== points.length) return null;

  return { itemId, title, recordingUrl, points: points.map(({ title, text, seconds }) => ({ title, text, seconds })) };
}

export function contextTimestamp(context: RecordingContext, seconds: number): string {
  return recordingTimestamp(context, seconds);
}
