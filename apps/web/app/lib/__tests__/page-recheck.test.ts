import { describe, expect, it } from "vitest";
import { applyRecheck, recheckSummary, markRecheckIncomplete } from "../page-recheck";
import type { PageFlag } from "../page-review-types";

const flag = (key: string | null, extra: Partial<PageFlag> = {}): PageFlag =>
  ({ key, problem: "unsupported", reason: "r", excerpt: "e", verdict: "agree", fixed: true, ...extra });
const at = "2026-11-06T00:00:00Z";

describe("applyRecheck", () => {
  const flags = [flag("agenda-1"), flag(null), flag("mention-5"), flag("agenda-9", { fixed: false })];

  it("keeps supported fixes and distinguishes structural moves from unverifiable claims", () => {
    const verdicts = new Map([["line-1", { verdict: "supported", reason: "" }], ["summary-0", { verdict: "cannot_check", reason: "" }]]);
    const out = applyRecheck(flags, [0, 1, 2], new Map([[0, ["line-1"]], [1, ["summary-0"]]]), verdicts, at);
    expect(out.held).toBe(2);
    expect(out.flags[1]).toMatchObject({fixed:true, recheck: {holds:false, checked:false}});
    expect(out.failed).toEqual([]);
    expect(out.incomplete).toHaveLength(1);
    expect(out.total).toBe(3);
    expect(out.flags[0]).toMatchObject({ fixed: true, recheck: { holds: true, checked: true } });
    expect(out.flags[2].recheck).toMatchObject({ holds: true, checked: false });
    expect(out.flags[3].recheck).toBeUndefined();
  });

  it("reopens a fix whose new text the records don't back", () => {
    const verdicts = new Map([["line-1", { verdict: "contradicted", reason: "The vote was 4-3." }], ["status", { verdict: "supported", reason: "" }]]);
    const out = applyRecheck(flags, [0, 1], new Map([[0, ["line-1"]], [1, ["status"]]]), verdicts, at);
    expect(out.held).toBe(1);
    expect(out.failed).toEqual([{ index: 0, reason: "The vote was 4-3." }]);
    expect(out.flags[0]).toMatchObject({ fixed: false, verdict: "agree", recheck: { holds: false, reason: "The vote was 4-3." } });
    expect(out.flags[1].fixed).toBe(true);
  });

  it("keeps a changed claim applied but unverified when the model skipped its verdict", () => {
    const out = applyRecheck(flags, [0], new Map([[0, ["missing"]]]), new Map(), at);
    expect(out.held).toBe(0);
    expect(out.flags[0]).toMatchObject({ fixed: true, recheck: { holds: false, checked: false } });
    expect(out.failed).toEqual([]);
  });

  it("writes the note's check paragraph", () => {
    expect(recheckSummary(3, 3, 3, [])).toBe("Checked: 3 of 3 fixes hold.");
    expect(recheckSummary(1, 1, 0, [])).toBe("Applied: 1 structural fix (not rechecked against the records).");
    expect(recheckSummary(2, 3, 1, ["Not backed on agenda-1: x"])).toBe(
      "Checked: 0 of 1 fix holds. Applied: 2 structural fixes (not rechecked against the records).\n• Doesn't hold: Not backed on agenda-1: x");
    expect(recheckSummary(0, 0, 0, [])).toBe("");
    expect(recheckSummary(1, 2, 2, [])).toContain("1 already applied but not fully verified");
  });

  it("clears stale successful checks when the post-write recheck times out without reopening an applied flag", () => {
    const previous = [flag("agenda-1", { recheck: { holds: true, checked: true, at: "old" } }), flag("agenda-2")];
    const result = markRecheckIncomplete(previous, [0], at, "Not re-checked: timeout");
    expect(result[0]).toMatchObject({ fixed: true, recheck: { holds: false, checked: false, at, reason: "Not re-checked: timeout" } });
    expect(result[1]).toEqual(previous[1]);
  });
});
