import { describe, expect, it } from "vitest";
import { watchMediaUrl, watchRecordingUrl, watchToday } from "../../app/lib/meeting-watch";

const official = "https://pub-langford.escribemeetings.com/Players/ISIStandAlonePlayer.aspx?Id=123";
const media = "https://video.isilive.ca/langford/recording.mp4";
const meeting = { meeting_date: "2026-12-08", status: "published", video_url: official };

describe("meeting watch page eligibility", () => {
  it("uses the date in Victoria and accepts the official recording only after its meeting date arrives", () => {
    const localToday = watchToday(new Date("2026-12-09T03:00:00Z"));
    expect(localToday).toBe("2026-12-08");
    expect(watchRecordingUrl(meeting, localToday)).toBe(official);
    expect(watchRecordingUrl({ ...meeting, meeting_date: "2026-12-09" }, localToday)).toBeNull();
  });

  it("excludes cancelled, postponed, missing and unsupported recordings", () => {
    for (const candidate of [
      { ...meeting, status: "Cancelled" }, { ...meeting, status: "Postponed" },
      { ...meeting, video_url: null }, { ...meeting, video_url: "https://example.com/my-video" },
      { ...meeting, video_url: official.replace("?Id=123", "") },
    ]) expect(watchRecordingUrl(candidate, "2026-12-10")).toBeNull();
  });

  it("only exposes stable raw HTTPS video files from the recording provider", () => {
    expect(watchMediaUrl(media)).toBe(media);
    for (const url of [media + "?token=secret", media + "#t=1", media.replace("video.isilive.ca", "example.com"), "not a URL"]) {
      expect(watchMediaUrl(url)).toBeNull();
    }
  });
});
