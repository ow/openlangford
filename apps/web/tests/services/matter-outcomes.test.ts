import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  compareEvents,
  extractEvents,
  groundedEvents,
  laterText,
  reportRecords,
  type EventFact,
} from "../../app/services/matter-outcomes.server";
import type { ReadPage } from "../../app/services/page-check.server";
const json = vi.hoisted(() => vi.fn());
vi.mock("../../app/services/ai/index.server", () => ({ getAiClient: () => ({ json }) }));
const m: EventFact = {
  ref: "ITEM 12",
  date: "2016-01-18",
  quote: "Approve the conversion",
  outcome: "approved",
  fact: "Council approved the conversion with conditions.",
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
  beforeEach(() => json.mockReset());
  it("extracts the result blind to the draft, then compares it with the complete timeline", async () => {
    json
      .mockResolvedValueOnce({ data: { events: [m] } })
      .mockResolvedValueOnce({
        data: {
          gaps: [
            {
              event: 1,
              key: "agenda-12",
              issue: "missing_result",
              reason: "The motion carried.",
              fix: "Record conditional approval.",
            },
          ],
        },
      });
    const events = await extractEvents(records);
    expect(json.mock.calls[0][0].prompt).toContain(records);
    expect(json.mock.calls[0][0].prompt).not.toContain(page.entries[0].text);
    const flags = await compareEvents(events, page);
    expect(json.mock.calls[1][0].prompt).toContain(page.entries[0].text);
    expect(json.mock.calls[1][0].prompt).toContain(m.fact);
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
