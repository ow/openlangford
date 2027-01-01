import { beforeEach, describe, expect, it, vi } from "vitest";
import { proveAgendaDuplicate, duplicateAgendaProof, checkStructuralPairs, type StructuralQuestion } from "../../app/services/structural-fix-proof.server";

const { json } = vi.hoisted(() => ({ json: vi.fn() }));
vi.mock("../../app/services/ai/index.server", () => ({ getAiClient: () => ({ json }) }));

const motion = { id: 5, text_content: "That Council approve the conversion.", result: "CARRIED" };
const a = { id: 1, meeting_id: 10, title: "Conversion", item_order: "9.1", motions: [motion] };
const b = { id: 2, meeting_id: 10, title: "Conversion", item_order: "9.2", motions: [motion] };

describe("structural fix proof", () => {
  beforeEach(() => json.mockReset());
  it("proves a repeated entry by its same meeting and motion, not a planner quote", async () => {
    const fake = { from(table: string) {
      const q = { select: () => q,
        in: () => Promise.resolve({ data: table === "agenda_items" ? [a, b] : [], error: null }),
        eq: () => Promise.resolve({ data: [], error: null }) };
      return q;
    } };
    expect(await proveAgendaDuplicate(fake as any, a.id, b.id)).toBe(true);
    expect(json).not.toHaveBeenCalled();
  });

  it("will not hide another year's motion, a different result, unique decisions or documents", () => {
    expect(duplicateAgendaProof(a, { ...b, meeting_id: 11 }, false)).toBe(false);
    expect(duplicateAgendaProof(a, { ...b, motions: [{ ...motion, result: "DEFEATED" }] }, false)).toBe(false);
    expect(duplicateAgendaProof({ ...a, motions: [motion, { id: 6, text_content: "That Council award a contract", result: "CARRIED" }] }, b, false)).toBe(false);
    expect(duplicateAgendaProof(a, b, true)).toBe(false);
    expect(duplicateAgendaProof({ ...a, debate_summary: "A resident spoke about the application." }, b, false)).toBe(false);
    expect(duplicateAgendaProof({ ...a, motions: [] }, { ...b, motions: [] }, false)).toBe(false);
  });

  const q: StructuralQuestion = { id: "move", relation: "same_project",
    left: { ref: "item:12", records: "ITEM 12 (2020-06-01): Rezoning\nMOTION: That Council adopt Bylaw No. 1870." },
    right: { ref: "topic:3339", records: "ITEM 13 (2020-04-01): Rezoning\nMOTION: That Council give first reading to Bylaw No. 1870." } };
  const actual = { id: "move", established: true, leftQuote: "That Council adopt Bylaw No. 1870.",
    rightQuote: "That Council give first reading to Bylaw No. 1870." };

  it("requires two real source refs and a second blind relationship proof for a move/merge", async () => {
    json.mockResolvedValueOnce({ data: { proofs: [actual] } })
      .mockResolvedValueOnce({ data: { verdicts: [{ id: "move", established: true }] } });
    expect(await checkStructuralPairs([q])).toEqual(new Set(["move"]));
    expect(json.mock.calls[1][0].prompt).toContain(actual.leftQuote);
    expect(json.mock.calls[1][0].prompt).toContain(actual.rightQuote);
    expect(json.mock.calls[1][0].prompt).not.toContain("ITEM 12 (2020-06-01)");
  });

  it("rejects one-sided, fabricated, ambiguous or failed pair evidence", async () => {
    json.mockResolvedValueOnce({ data: { proofs: [{ ...actual, rightQuote: "That Council give first reading to Bylaw No. 9999." }] } });
    expect(await checkStructuralPairs([q])).toEqual(new Set());
    expect(json).toHaveBeenCalledTimes(1);
    json.mockReset().mockResolvedValueOnce({ data: { proofs: [actual] } })
      .mockResolvedValueOnce({ data: { verdicts: [{ id: "move", established: false }] } });
    expect(await checkStructuralPairs([q])).toEqual(new Set());
    expect(await checkStructuralPairs([{ ...q, left: { ...q.left, records: "" } }])).toEqual(new Set());
  });
});
