import { it, expect } from "vitest";
import { withReviewTrace, reviewTrace, traceInference } from "~/services/review-trace.server";

it("keeps verdicts, links and metrics per run, not raw responses, requests or staff text", async () => {
  const runs = await Promise.all(["supported", "cannot_check"].map(verdict => withReviewTrace(async () => {
    const start = Date.now();
    await Promise.resolve();
    reviewTrace("page_verify", [{ verdict, id: "a", note: "raw", source: "raw", prompt: "raw", quote: "raw" }]);
    reviewTrace("search", { ref: "item:5", args: { query: "a@domain.test", url: "https://example.org/?api=bad" } });
    traceInference("page_verify", start, { inputTokens: 23, outputTokens: 15 });
    traceInference("research", start);
    return verdict;
  })));
  for (const {value, trace} of runs) {
    expect(trace.events[0].detail).toEqual([{ verdict: value, id: "a" }]);
    expect(trace.events[1].detail).toMatchObject({ ref: "item:5" });
    expect(trace).toMatchObject({ inputTokens: 23, outputTokens: 15, calls: 2 });
    expect(JSON.stringify(trace)).not.toMatch(/raw|@domain|api=bad/);
    expect(trace.events[3].detail).toMatchObject({ ok: false });
  }
});

import { sameRecommendation } from "~/services/page-check.server";
import type { PageFlag } from "~/lib/page-review-types";
it("does not reuse a vote when the recommendation or its proof changes", () => {
  const voted: PageFlag = { key: null, problem: "unsupported", excerpt: "Claim", verdict: "agree",
    reason: "Find the source", research: { verdict: "not_found", verified: false, ref: null, quote: null, explanation: "" } };
  const proposed: PageFlag = { ...voted, fix: "Correct the amount", research: { ...voted.research!,
    verdict: "contradicted", verified: true, ref: "item:1", quote: "The total is $34" } };
  expect(sameRecommendation(voted, proposed)).toBe(false);
  expect(sameRecommendation(proposed, { ...proposed, fix: "Delete the amount" })).toBe(false);
  expect(sameRecommendation(proposed, { ...proposed, research: { ...proposed.research!, ref: "item:2" } })).toBe(false);
  expect(sameRecommendation(proposed, { ...proposed, verdict: null } as PageFlag)).toBe(true);
});
