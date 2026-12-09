import { describe, expect, it } from "vitest";
import { contextTimestamp, recordingContext } from "../recording-context";

const recordingUrl = "https://video.isilive.ca/langford/meeting.mp4";
const point = { title: "Why this mattered", text: "Staff explained the options.", seconds: 12180 };
const payload = { itemId: 13775, title: "Why Council debated this", recordingUrl, points: [point] };

describe("recording context", () => {
  it("returns only safe editorial fields and keeps a direct source for seeking", () => {
    const context = recordingContext({ recording_context: { ...payload, points: [{ ...point, private: true }] } }, "Occurred");
    expect(context).toEqual(payload);
    expect(contextTimestamp(context!, point.seconds)).toBe(recordingUrl + "#t=12180");
  });

  it("is independent of minutes but does not display on a cancelled meeting", () => {
    const meta = { recording_context: payload };
    expect(recordingContext(meta, "Occurred")).toEqual(payload);
    expect(recordingContext(meta, "Cancelled")).toBeNull();
  });

  it("reads an optional short lead without requiring it for existing recaps", () => {
    const lead = "Council stopped the tender before negotiating a final price.";
    expect(recordingContext({ recording_context: { ...payload, intro: lead } })?.intro).toBe(lead);
    expect(recordingContext({ recording_context: { ...payload, intro: " ".repeat(501) } })?.intro).toBeUndefined();
    expect(recordingContext({ recording_context: payload })?.intro).toBeUndefined();
  });

  it("keeps cited background separate from timestamps and rejects unsafe sources", () => {
    const good = { label: "Staff estimate", href: "https://langford.ca/waste" };
    const note = { title: "Money spent", text: "The figure is an estimate.", sources: [good] };
    const mixed = { ...note, sources: [good, { label: "Bad source", href: "javascript:alert(1)" },
      { label: "Embedded credentials", href: "https://user@example.test/unsafe" }] };
    const result = recordingContext({ recording_context: { ...payload, background: [mixed, { ...note, sources: [] }] } });
    expect(result?.points).toEqual([point]);
    expect(result?.background).toEqual([note]);
  });

  it("rejects mismatched hosts, malformed details and duplicate timestamps", () => {
    const read = (recording_context: unknown) => recordingContext({ recording_context });
    expect(read({ ...payload, recordingUrl: "https://example.test/langford/meeting.mp4" })).toBeNull();
    expect(read({ ...payload, points: [{ ...point, seconds: 86400 }] })).toBeNull();
    expect(read({ ...payload, points: [point, point] })).toBeNull();
  });
});
