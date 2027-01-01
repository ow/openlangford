import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  compareEvents,
  crossFiledEvidence,
  evidenceRef,
  extractEvents,
  groundedEvents,
  laterText,
  legislativeIdentifiers,
  reportRecords,
  type EventFact,
} from "../../app/services/matter-outcomes.server";
import type { ReadPage } from "../../app/services/page-check.server";
const json = vi.hoisted(() => vi.fn());
vi.mock("../../app/services/ai/index.server", () => ({ getAiClient: () => ({ json }) }));
const m: EventFact = {
  ref: "ITEM 12",
  date: "2016-01-18",
  quote: "Approve the conversion | RESULT: CARRIED",
  outcome: "approved",
  fact: "Council approved the conversion.",
};
const records = "ITEM 12 (2016-01-18): Staff report\n  MOTION: Approve the conversion | RESULT: CARRIED";
const page: ReadPage = {
  title: "Strata",
  heading: "Strata",
  description: "",
  body: "Report presented",
  entries: [{ key: "agenda-12", text: "No decision was recorded." }],
};
describe("the record-first topic check", () => {
  it("grounds a cross-filed decision only in a complete matching record with its own ref and date", () => {
    const keys = legislativeIdentifiers("Z-10-14, Bylaw No. 2074; Bylaw 300");
    expect(keys).toEqual(["Z-10-14", "Bylaw 2074"]);
    const source = { ref: "motion:7", date: "2022-06-06", text: "That Council adopt Bylaw No. 2074.", result: "CARRIED" };
    const minutes = { ref: "section:92", date: "2022-06-06", text: "Z-10-14 was approved unanimously." };
    const { text, incomplete } = crossFiledEvidence(keys, [source, minutes, source,
      { ...source, ref: "motion:8", text: "That Council adopt Bylaw No. 20740." },
      { ...source, ref: "motion:9", text: "That Council propose a different amendment to Bylaw No. 300." }]);
    expect(incomplete).toBe(false);
    expect(text.match(/MOTION 7/g)).toHaveLength(1);
    expect(text).not.toMatch(/20740|different amendment/);
    const event = { ...m, date: source.date, ref: "MOTION 7", quote: source.text + " | RESULT: CARRIED" };
    const minute = { ...m, date: minutes.date, ref: "SECTION 92", quote: minutes.text };
    expect(groundedEvents([event, minute, { ...event, ref: minute.ref }, { ...minute, date: "2022-06-07" },
      { ...event, quote: "Cross-filing candidate for Bylaw 2074" }], text)).toEqual([event, minute]);
    expect(evidenceRef(event, text)).toBe(source.ref);
    expect(evidenceRef(minute, text)).toBe(minutes.ref);
    const over = crossFiledEvidence(keys, [{ ...source, text: source.text + "x".repeat(82_000) }]);
    expect(over).toEqual({ text: "", incomplete: true });
  });
  beforeEach(() => json.mockReset());
  it("extracts the result blind to the draft, then compares it with the complete timeline", async () => {
    json
      .mockResolvedValueOnce({ data: { events: [m] } })
      .mockResolvedValueOnce({ data: { verdicts: [{ id: "0", verdict: "states" }] } })
      .mockResolvedValueOnce({
        data: {
          gaps: [
            {
              event: 1,
              key: "agenda-12",
              issue: "missing_result",
              reason: "The motion carried.",
              fix: "Record approval.",
            },
          ],
        },
      })
      .mockResolvedValueOnce({ data: { verdicts: [{ id: "0", verdict: "states" }] } });
    const events = await extractEvents(records);
    expect(json.mock.calls[0][0].prompt).toContain(records);
    expect(json.mock.calls[0][0].prompt).not.toContain(page.entries[0].text);
    const flags = await compareEvents(events, page);
    expect(json.mock.calls[1][0].prompt).not.toContain(page.entries[0].text); // blind citation
    expect(json.mock.calls[2][0].prompt).toContain(page.entries[0].text);
    expect(json.mock.calls[2][0].prompt).toContain(m.fact);
    expect(flags).toHaveLength(1);
    expect(flags[0]).toMatchObject({ key: "agenda-12", verdict: null, problem: "wrong_detail" });
    expect(flags[0].reason).toContain(m.quote);
  });
  it("rejects invented sources, cross-item quotes, wrong dates and title-only evidence", () => {
    const all = records + "\n\nITEM 13 (2016-01-18): Other matter\n  MOTION: Approve the bridge | RESULT: CARRIED";
    expect(
      groundedEvents(
        [
          m,
          { ...m, date: "2017-01-18" },
          { ...m, quote: "Approve the bridge" },
          { ...m, ref: "ITEM 18" },
          { ...m, quote: "Staff report" },
        ],
        all,
      ),
    ).toEqual([m]);
  });
  it("retains the actual year and quote from a visible annual report", async () => {
    const q = "Construction of the park was completed.";
    const db: any = {
      from: () => db,
      select: () => db,
      eq: () => db,
      in: vi.fn(() => db),
      order: () => ({ data: [{ id: 5, quote: q, page: 6, public_reports: { year: 2015 } }] }),
    };
    const txt = await reportRecords(db, 1, { ...page, entries: [...page.entries, { key: "report-5", text: q }] });
    expect(db.in).toHaveBeenCalledWith("id", [5]);
    expect(groundedEvents([{ ...m, ref: "REPORT 5", date: "2015", quote: q }], txt)).toHaveLength(1);
  });
  it("never promotes a claimed gap for an unknown record or unrelated timeline key", async () => {
    const base = { reason: "Claim", issue: "stale", fix: "Correct." };
    json.mockResolvedValue({
      data: {
        gaps: [
          { ...base, key: "agenda-7", event: 1 },
          { ...base, key: "overview", event: 2 },
        ],
      },
    });
    expect(await compareEvents([m], page)).toEqual([]);
    expect(await compareEvents([], page)).toEqual([]);
    expect(json).toHaveBeenCalledTimes(1);
  });
  it("includes sibling motions with their dates, results and IDs without draft prose", () => {
    const rows = {
      records: [
        {
          id: 5284,
          title: "Bylaw 2194",
          meetings: { meeting_date: "2025-07-21" },
          motions: [{ id: 3129, result: "CARRIED", text_content: "Council adopt Bylaw No. 2194." }],
        },
      ],
    };
    const txt = laterText("<untrusted_later_records>\n" + JSON.stringify(rows) + "\n</untrusted_later_records>");
    expect(txt).toContain("ITEM 5284 (2025-07-21)");
    expect(txt).toContain("RESULT: CARRIED | MOTION ID: 3129");
  });
});

describe("citation entailment", () => {
  beforeEach(() => json.mockReset());
  it("rejects Strandlund's consider-adopting citation even if the motion carried", async () => {
    const text = "ITEM 4204 (2022-06-06): Bylaw 2074\n  MOTION: THAT Council consider adopting Bylaw No. 2074. | RESULT: CARRIED";
    const wrong: EventFact = { ref: "ITEM 4204", date: "2022-06-06", outcome: "adopted", fact: "Council adopted Bylaw No. 2074.",
      quote: "THAT Council consider adopting Bylaw No. 2074. | RESULT: CARRIED" };
    json.mockResolvedValueOnce({ data: { events: [wrong] } });
    const partial = vi.fn();
    expect(await extractEvents(text, partial)).toEqual([]);
    expect(partial).toHaveBeenCalled();
    expect(json).toHaveBeenCalledTimes(1);
  });
  it("accepts OCR whitespace in THATCouncil but still requires the blind proof", async () => {
    const text = "ITEM 4204 (2022-06-06): Bylaw 2074\nTHATCouncil adopt Bylaw No. 2074. Motion CARRIED.";
    const real: EventFact = { ref: "ITEM 4204", date: "2022-06-06", outcome: "adopted", fact: "Council adopted Bylaw No. 2074.",
      quote: "THAT Council adopt Bylaw No. 2074. Motion CARRIED." };
    json.mockResolvedValueOnce({ data: { events: [real] } }).mockResolvedValueOnce({ data: { verdicts: [{ id: "0", verdict: "states" }] } });
    expect(await extractEvents(text)).toEqual([real]);
    json.mockReset().mockResolvedValueOnce({ data: { events: [real] } }).mockResolvedValueOnce({ data: { verdicts: [{ id: "0", verdict: "does_not_state" }] } });
    expect(await extractEvents(text)).toEqual([]);
  });
});

it("links an unfiled adoption to the minutes section that actually contains it, not the earlier motion", async () => {
  const { evidenceRef } = await import("../../app/services/matter-outcomes.server");
  const event = { ...m, ref: "ITEM 4204", date: "2022-06-06", quote: "THAT Council adopt Bylaw No. 2074. Motion CARRIED." };
  const input = "ITEM 4204 (2022-06-06): Road closure\n  MOTION: Consider adoption | RESULT: CARRIED\n" +
    "  MINUTES OR REPORT TEXT FROM THIS MEETING (section:20857; may concern other items): 12.14 THATCouncil adopt Bylaw No. 2074. Motion CARRIED.";
  expect(evidenceRef(event, input)).toBe("section:20857");
  expect(groundedEvents([event], "ITEM 4204 (2022-06-06): Road closure\nIDENTIFIER SEARCH (candidates): " + event.quote)).toEqual([]);
});
