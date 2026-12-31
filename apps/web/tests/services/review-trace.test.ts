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
