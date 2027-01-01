import { beforeEach, describe, expect, it, vi } from "vitest";
import { checkCitations, quoteBacked } from "../../app/services/citation-gate.server";
import { recheckClaims, verifyAgainstRecords } from "../../app/services/page-verify.server";
import { applyRecheck } from "../../app/lib/page-recheck";

const { json, research, readRecord } = vi.hoisted(() => ({ json: vi.fn(), research: vi.fn(), readRecord: vi.fn() }));
vi.mock("../../app/services/ai/index.server", () => ({ getAiClient: () => ({ json }) }));
vi.mock("../../app/services/record-research.server", () => ({ research, readRecord, CHECK_STATEMENT: {} }));

// Uses the real meeting-page claim builder and verifier with a minimal read-only fixture. Never contacts a model.
function db() {
  const tables: Record<string, any[]> = {
    meetings: [{ id: 10, slug: "meeting" }],
    agenda_items: [{ id: 25, meeting_id: 10, title: "Budget", plain_english_summary: "Staff said rates would increase 2.95%.",
      meetings: { meeting_date: "2022-06-06" } }],
    motions: [{ id: 3, agenda_item_id: 25, text_content: "That Council receive the budget.", result: "CARRIED", votes: [] }],
  };
  return { from(table: string) {
    let rows = tables[table] || [];
    const q: any = {
      select: () => q, order: () => q, range: () => q,
      eq: (k: string, v: any) => { rows = rows.filter(r => r[k] === v); return q; },
      in: (k: string, v: any[]) => { rows = rows.filter(r => v.includes(r[k])); return q; },
      maybeSingle: () => Promise.resolve({ data: rows[0] ?? null, error: null }),
      then: (resolve: any) => resolve({ data: rows, error: null }),
    };
    return q;
  } } as any;
}
const initial = { data: { verdicts: [{ id: "item-25", verdict: "contradicted", source: "Council received the budget.", reason: "The number is not in the motion.", fix: "Remove the 2.95% figure." }] } };
describe("citation safety gates", () => {
  beforeEach(() => { json.mockReset(); research.mockReset(); readRecord.mockReset(); });

  it("matches OCR THATCouncil but not notes, titles, invented or edited numbers", () => {
    expect(quoteBacked("THAT Council adopt the bylaw. CARRIED.", "THATCouncil adopt the bylaw. CARRIED.")).toBe(true);
    expect(quoteBacked("The rate is 2.95%.", 'ITEM 25 (2022-06-06): The rate is 2.95%.\n  NOTES (model-written): The rate is 2.95%.')).toBe(false);
    expect(quoteBacked("The rate is 2.95%.", "The rate is 2.59%.")).toBe(false);
  });

  it("doesn't let an absence, a failed search, or an unavailable ref authorize removing a figure", async () => {
    for (const found of [null, { verdict: "not_found", quote: null, ref: null, explanation: "No result" },
      { verdict: "contradicted", quote: "Council approved the budget.", ref: "section:1", explanation: "Not supported" }]) {
      json.mockReset().mockResolvedValueOnce(initial);
      if (found) research.mockResolvedValueOnce(found); else research.mockRejectedValueOnce(new Error("search failed"));
      readRecord.mockResolvedValueOnce("No record section:1.");
      const coverage={warning:null};
      const flags = await verifyAgainstRecords(db(), "/meetings/meeting", undefined, coverage);
      expect(flags).toEqual([]);
      expect(coverage.warning).toContain("1 remains unverified");
    }
  });

  it("doesn't let a real but unrelated passage become a corrective flag", async () => {
    const quote = "There were no questions from Council.";
    research.mockResolvedValueOnce({ verdict: "contradicted", quote, ref: "section:1", explanation: "No rates stated" });
    readRecord.mockResolvedValueOnce("Minutes heading\n" + quote);
    json.mockResolvedValueOnce(initial).mockResolvedValueOnce({ data: { verdicts: [
      { id: "item-25", verdict: "does_not_state" }, { id: "item-25:fix", verdict: "does_not_state" },
    ] } });
    const coverage={warning:null};
    const flags = await verifyAgainstRecords(db(), "/meetings/meeting", undefined,coverage);
    expect(flags).toEqual([]);
    expect(coverage.warning).toContain("1 remains unverified");
    expect(json.mock.calls[1][0].prompt).not.toContain("No rates stated");
    expect(json.mock.calls[1][0].prompt).toContain(quote);
  });

  it("permits a correction only when the real source contradicts the statement AND establishes the fix", async () => {
    const quote = "Staff confirmed rates will increase 3.25%, not 2.95%.";
    research.mockResolvedValueOnce({ verdict: "contradicted", quote, ref: "section:1", explanation: "Different percentage" });
    readRecord.mockResolvedValueOnce(quote);
    json.mockResolvedValueOnce(initial).mockResolvedValueOnce({ data: { verdicts: [
      { id: "item-25", verdict: "states" }, { id: "item-25:fix", verdict: "does_not_state" },
    ] } });
    const flags = await verifyAgainstRecords(db(), "/meetings/meeting");
    expect(flags[0]).toMatchObject({ reason: expect.stringContaining("Contradicted by the record"), research: { verdict: "contradicted", verified: true, quote } });
    expect(flags[0].fix).toBeUndefined(); // the old suggested removal wasn't proved
  });

  it("keeps an applied fix unverified rather than reopening when a model says supported without a source", async () => {
    json.mockResolvedValueOnce({ data: { verdicts: [{ id: "a", verdict: "supported", source: null, reason: "Seems fine" }] } });
    const verdicts = await recheckClaims([{ id: "a", key: null, text: "The rate is 2.95%." }], "The city received the budget.");
    const checked = applyRecheck([{ key: null, problem: "unsupported", reason: "rate", excerpt: "rate", verdict: "agree", fixed: true }],
      [0], new Map([[0, ["a"]]]), verdicts, "now");
    expect(checked.flags[0]).toMatchObject({ fixed: true, recheck: { holds: false, checked: false } });
    expect(checked.incomplete).toHaveLength(1);
    expect(checked.failed).toEqual([]);
  });

  it("leaves a durable rewrite instruction unproved when its quote merely omits the challenged detail", async () => {
    json.mockResolvedValueOnce({ data: { verdicts: [{ id: "rewrite", verdict: "does_not_state" }] } });
    const proofs = await checkCitations([{ id: "rewrite", relation: "correction", claim: "Remove the 2.95% figure",
      quote: "Council received the budget.", record: "Minutes\nCouncil received the budget." }]);
    expect(proofs.get("rewrite")).toBe("does_not_state");
  });

  it("treats ITEM and RECORD item views of one source as one citation", async () => {
    const quote = "Approve the conversion | RESULT: CARRIED";
    const corpus = `ITEM 12 (2016-01-18): Staff report\n  MOTION: ${quote}\n\nRECORD item:12 (read by the fix agent):\n  MOTION: ${quote}`;
    json.mockResolvedValueOnce({ data: { verdicts: [{ id: "same", verdict: "states" }] } });
    expect((await checkCitations([{ id: "same", claim: "Council approved the conversion", quote, record: corpus }])).get("same")).toBe("states");
    expect(json).toHaveBeenCalledTimes(1);
    json.mockResolvedValueOnce({ data: { verdicts: [{ id: "motion", verdict: "states" }] } });
    const nested = `ITEM 12 (2016-01-18): Staff report\n  MOTION: ${quote} | MOTION ID: 555\n\nRECORD motion:555 (read by the fix agent):\n${quote}`;
    expect((await checkCitations([{ id: "motion", claim: "Council approved the conversion", quote, record: nested }])).get("motion")).toBe("states");
    expect(json).toHaveBeenCalledTimes(2);
    const distinct = corpus + "\n\nITEM 13 (2016-01-18): Different report\n  MOTION: " + quote;
    expect((await checkCitations([{ id: "ambiguous", claim: "Council approved the conversion", quote, record: distinct }])).get("ambiguous")).toBe("does_not_state");
    expect(json).toHaveBeenCalledTimes(2);
  });

  it("anchors dated bylaw proof to the actual bylaw and blocks considering a reading", async () => {
    const quote = "adopted June 6, 2022";
    json.mockResolvedValueOnce({ data: { verdicts: [{ id: "dated", verdict: "states" }] } });
    expect((await checkCitations([{ id: "dated", claim: "Bylaw 2074 was adopted", quote,
      record: "ITEM 12 (2022-06-06): Something else\nCARRIED\nDATED BYLAW bylaw:2074 (Bylaw No. 2074): " + quote }])).get("dated")).toBe("states");
    expect(json.mock.calls[0][0].prompt).toContain('DATED BYLAW bylaw:2074');
    const proposed = "Council consider giving Road Closure Bylaw 2095 readings. CARRIED";
    expect((await checkCitations([{ id: "reading", claim: "reading", quote: proposed, record: proposed }])).get("reading")).toBe("only_proposes");
    expect(json).toHaveBeenCalledTimes(1);
  });

  it("does not reopen when a quoted fact and a general context statement were applied together", async () => {
    const quote = "Council directed staff to prepare a bylaw.";
    json.mockResolvedValueOnce({ data: { verdicts: [
      { id: "fact", verdict: "supported", source: quote, reason: "The motion directed it" },
      { id: "context", verdict: "supported", source: null, reason: "General context" },
    ] } }).mockResolvedValueOnce({ data: { verdicts: [{ id: "fact", verdict: "states" }] } });
    const verdicts = await recheckClaims([{ id: "fact", key: null, text: quote }, { id: "context", key: null, text: "Council considers bylaws at meetings." }], quote);
    const result = applyRecheck([{ key: null, problem: "wrong_detail", reason: "status", excerpt: "status", verdict: "agree", fixed: true }],
      [0], new Map([[0, ["fact", "context"]]]), verdicts, "now");
    expect(result.flags[0]).toMatchObject({ fixed: true, recheck: { checked: false, holds: false } });
    expect(result.failed).toEqual([]);
  });
});
