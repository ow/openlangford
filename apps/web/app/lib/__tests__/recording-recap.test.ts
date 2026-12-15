import { describe, expect, it } from "vitest";
import { recordingRecap, recordingTimestamp } from "../recording-recap";

const recordingUrl = "https://video.isilive.ca/langford/meeting.mp4";
const entry = { itemId: 13775, seconds: 12099, title: "Procurement closed", text: "The bylaw was not repealed." };
const meta = { recording_recap: { recordingUrl, entries: [entry], private_pipeline_data: "never sent" } };

describe("recording recap", () => {
  it("exposes reviewed recording copy and an official source timestamp", () => {
    const recap = recordingRecap(meta, { status: "Planned", has_minutes: false });
    expect(recap).toEqual({ recordingUrl, entries: [entry] });
    expect(recordingTimestamp(recap!, entry.seconds)).toBe(recordingUrl + "#t=12099");
  });

  it("defers to official minutes and never shows a recap for cancelled meetings", () => {
    expect(recordingRecap(meta, { has_minutes: true })).toBeNull();
    expect(recordingRecap(meta, { status: "Cancelled", has_minutes: false })).toBeNull();
  });

  it("allows a draft minutes citation without changing recap eligibility", () => {
    const draftMinutesUrl = "https://pub-langford.escribemeetings.com/FileStream.ashx?DocumentId=19651";
    const withDraft = (url: string) => ({ recording_recap: { ...meta.recording_recap, draftMinutesUrl: url } });
    expect(recordingRecap(withDraft(draftMinutesUrl), {})?.draftMinutesUrl).toBe(draftMinutesUrl);
    expect(recordingRecap(withDraft(draftMinutesUrl), { has_minutes: true })).toBeNull();
    for (const unsafe of [draftMinutesUrl + "&next=other", "https://pub-langford.escribemeetings.com.evil.test/FileStream.ashx?DocumentId=19651", "javascript:alert(1)"]) {
      expect(recordingRecap(withDraft(unsafe), {})?.draftMinutesUrl).toBeUndefined();
    }
  });

  it("does not render arbitrary URL schemes, new hosts or duplicate timeline IDs", () => {
    for (const url of ["javascript:alert(1)", "https://example.test/meeting.mp4", "https://video.isilive.ca.evil.test/langford/meeting.mp4"]) {
      expect(recordingRecap({ recording_recap: { recordingUrl: url, entries: [entry] } }, {})).toBeNull();
    }
    expect(recordingRecap({ recording_recap: { recordingUrl, entries: [entry, entry] } }, {})).toBeNull();
    expect(recordingRecap({ recording_recap: { recordingUrl, entries: [{ ...entry, seconds: -1 }] } }, {})).toBeNull();
  });
});
