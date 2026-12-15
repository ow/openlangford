/** A reviewed editorial note until the official minutes supersede it, not a structured vote. */
export interface RecordingOutcome {
  itemId: number;
  title: string;
  text: string;
}

export interface RecordingRecapEntry extends RecordingOutcome {
  seconds: number;
}

export interface RecordingRecap {
  recordingUrl: string;
  entries: RecordingRecapEntry[];
  draftMinutesUrl?: string;
}

export function recordingRecap(meta: unknown, meeting: { has_minutes?: boolean | null; status?: string | null }): RecordingRecap | null {
  if (meeting.has_minutes || meeting.status?.toLowerCase() === "cancelled" || !meta || typeof meta !== "object") return null;
  const value = (meta as { recording_recap?: unknown }).recording_recap;
  if (!value || typeof value !== "object") return null;
  const { recordingUrl, entries, draftMinutesUrl } = value as Partial<RecordingRecap>;
  if (typeof recordingUrl !== "string" || !/^https:\/\/video\.isilive\.ca\/langford\/[a-z0-9_.-]+\.mp4$/i.test(recordingUrl)
    || !Array.isArray(entries) || !entries.length || entries.length > 12) return null;
  if (!entries.every((entry) => entry && Number.isSafeInteger(entry.itemId) && entry.itemId > 0
    && typeof entry.title === "string" && entry.title.length > 0 && entry.title.length <= 120
    && typeof entry.text === "string" && entry.text.length > 0 && entry.text.length <= 700
    && Number.isSafeInteger(entry.seconds) && entry.seconds >= 0 && entry.seconds < 86400)) return null;
  if (new Set(entries.map((entry) => entry.itemId)).size !== entries.length) return null;

  const draftSource = typeof draftMinutesUrl === "string"
    && /^https:\/\/pub-langford\.escribemeetings\.com\/FileStream\.ashx\?DocumentId=[1-9]\d*$/i.test(draftMinutesUrl)
    ? { draftMinutesUrl } : {};
  return { recordingUrl, ...draftSource, entries: entries.map(({ itemId, title, text, seconds }) => ({ itemId, title, text, seconds })) };
}

export function recordingTimestamp(recap: Pick<RecordingRecap, "recordingUrl">, seconds: number): string {
  return recap.recordingUrl + "#t=" + seconds;
}

export function recordingOutcomeAnchor(itemId: number) {
  return `recording-outcome-${itemId}`;
}
