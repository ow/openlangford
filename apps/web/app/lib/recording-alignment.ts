/** Map the meeting timeline onto a recording that includes a different lead-in. */
export function recordingOffset(meta: unknown, videoUrl: string | null | undefined): number {
  if (!videoUrl || typeof meta !== "object" || meta === null || !("recording_alignment" in meta)) return 0;
  const alignment = meta.recording_alignment;
  if (typeof alignment !== "object" || alignment === null ||
      !("video_url" in alignment) || alignment.video_url !== videoUrl ||
      !("offset_seconds" in alignment)) return 0;
  const offset = alignment.offset_seconds;
  return typeof offset === "number" && Number.isFinite(offset) && offset > 0 ? offset : 0;
}

export function toTimelineTime(mediaTime: number, offset: number): number {
  return Math.max(0, mediaTime - offset);
}

export function toMediaTime(timelineTime: number, offset: number): number {
  return Math.max(0, timelineTime) + offset;
}
