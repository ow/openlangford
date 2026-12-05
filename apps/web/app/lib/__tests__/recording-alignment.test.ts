import { describe, expect, it } from "vitest";
import { recordingOffset, toMediaTime, toTimelineTime } from "../recording-alignment";

describe("meeting recording alignment", () => {
  const url = "https://city.example/player?id=1";
  const meta = { recording_alignment: { video_url: url, offset_seconds: 35.35 } };

  it("seeks and highlights using the same meeting clock", () => {
    const offset = recordingOffset(meta, url);
    expect(toMediaTime(250, offset)).toBeCloseTo(285.35);
    expect(toTimelineTime(285.35, offset)).toBeCloseTo(250);
    expect(toTimelineTime(10, offset)).toBe(0);
    expect(toMediaTime(0, offset)).toBe(35.35);
  });

  it("does not shift ordinary meetings or a different recording", () => {
    expect(recordingOffset(meta, "https://city.example/player?id=2")).toBe(0);
    expect(recordingOffset(null, url)).toBe(0);
    expect(recordingOffset({ recording_alignment: { video_url: url, offset_seconds: -2 } }, url)).toBe(0);
    expect(toMediaTime(250, 0)).toBe(250);
    expect(toTimelineTime(250, 0)).toBe(250);
  });
});
