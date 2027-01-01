import { describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { ProviderRequest } from "~/services/ai/providers/types";
import { STUDIO_MODEL } from "~/services/ai/providers/studio.server";
import { runWithAiRequestContext } from "~/services/ai/usage-sink.server";
import {
  investigateMatter,
  investigationToFlags,
  type InvestigationOptions,
} from "~/services/matter-investigator.server";

const db = {} as SupabaseClient;
const page = { title: "Penwood", heading: "Penwood", description: "", entries: [], body: "No decision recorded" };
const blank = { steps: [], leads: [], conflicts: [], identifiers: [], answers: [], calls: [], status: "finished" };
const step = {
  id: "s1",
  ref: "section:8",
  quote: "Approved with conditions.",
  date: "2022-04-01",
  body: "Council",
  action: "Approved conversion",
  conditions: "Registration",
  outcome: "approved",
};
const call = (name: string, args: Record<string, string>) => ({
  name,
  args: {
    topic: null,
    meeting: null,
    identifier: null,
    query: null,
    kinds: null,
    body: null,
    from: null,
    to: null,
    ref: null,
    part: null,
    cursor: null,
    ...args,
  },
});
const discovery = {
  ...blank,
  status: "continue",
  calls: [call("history", { identifier: "file Z-10-14" }), call("meeting_outline", { meeting: "meeting:2" })],
};
const read = { ...blank, status: "continue", calls: [call("read", { ref: "section:8" })] };
const close = { ...blank, steps: [step] };
const answer = { ...blank, answers: [{ key: "page", verdict: "stated differently", steps: ["s1"], looked: "" }] };
const states = { verdict: "states", reason: "Explicit decision" };
const issue = { key: "page", kind: "contradicted_detail", detail: "Council did approve it.", citations: ["s1"] };
async function replay(replies: unknown[], options: InvestigationOptions = {}, input = page) {
  const requests: ProviderRequest[] = [];
  const local = async (req: ProviderRequest) => {
    requests.push(req);
    if (!replies.length) throw new Error("No more responses");
    return { text: JSON.stringify(replies.shift()), inputTokens: 101, outputTokens: 51 };
  };
  const tools = {
    call: vi.fn(async (name: string, args: Record<string, unknown>) => {
      if (name === "topic")
        return { topic: { title: "Penwood", identifier: "Z-10-14" }, rows: [{ meeting: "meeting:2", ref: "item:1" }] };
      if (name === "read")
        return { ref: args.ref, text: "Council April 1, 2022. Penwood. Approved with conditions. Registration." };
      return { rows: [{ ref: "section:8", preview: "Do not cite the search preview." }] };
    }),
  };
  const result = await runWithAiRequestContext({ staffStudio: { local } }, () =>
    investigateMatter(db, 1, input, { tools, ...options }),
  );
  return { requests, result, tools };
}

describe("matter shadow entry point", () => {
  it("only provides filed transcript leads in the second pass, without an extra model call", async () => {
    const { requests, result } = await replay(
      [discovery, read, close, answer, states, { findings: [] }],
      {},
      { ...page, description: "The rate increase was 2.95%." },
    );
    expect(requests).toHaveLength(6);
    expect(requests.slice(0, 3).some((r) => r.prompt.includes("2.95"))).toBe(false);
    expect(requests[3].prompt).toContain("TRANSCRIPT_LEADS");
    expect(result.ledger.filter((l) => l.name === "search").map((l) => l.args)).toEqual([
      { query: "2.95", kinds: ["transcript"], filedMeetings: [2] },
    ]);
  });
  it("requires a local provider before touching records", async () => {
    await expect(investigateMatter(db, 1, page)).rejects.toThrow("local Studio");
  });
  it("investigates blind, grounds a revised step, then checks the page and judges separately", async () => {
    const bad = { ...close, steps: [{ ...step, quote: "Do not cite the search preview." }] };
    const { requests, result } = await replay([discovery, read, bad, close, answer, states, { findings: [issue] }]);
    expect(result.status).toBe("complete");
    expect(result.findings).toEqual([expect.objectContaining(issue)]);
    expect(requests.every((r) => r.model === STUDIO_MODEL)).toBe(true);
    expect(requests.slice(0, 4).every((r) => !r.prompt.includes(page.body))).toBe(true);
    expect(requests[3].prompt).toContain("quote verbatim");
    expect(requests[1].prompt.startsWith(requests[0].prompt)).toBe(true);
    expect(JSON.stringify(result)).not.toContain("Do not cite the search preview.");
    expect(JSON.stringify(result)).not.toContain("Council April 1, 2022.");
    expect(requests[4].prompt).toContain(page.body);
    expect(requests[5].prompt).not.toContain(page.body);
    expect(requests[6].prompt).toContain(page.body);
    expect(result.ledger.map((l) => l.name)).toEqual(["topic", "history", "meeting_outline", "read"]);
    expect(result.trace[5]).toMatchObject({ stage: "matter_citation", inputTokens: 101, outputTokens: 51 });
  });
  it("keeps a failed citation out of the judge's input and rejects its use", async () => {
    const { result, requests } = await replay([
      discovery,
      read,
      close,
      answer,
      { verdict: "only_proposes", reason: "Not a decision" },
      { findings: [issue] },
    ]);
    expect(result.status).toBe("incomplete");
    expect(result.findings).toEqual([]);
    expect(result.notes.leads[0].status).toBe("open");
    expect(requests.at(-1)?.prompt).not.toContain(step.quote);
  });
  it("doesn't accept a missing outcome without both ends of its chain", async () => {
    const { result } = await replay([
      discovery,
      read,
      close,
      answer,
      states,
      { findings: [{ ...issue, kind: "missing_outcome" }] },
    ]);
    expect(result.status).toBe("incomplete");
    expect(result.findings).toEqual([]);
  });
  it("does not mistake absence for a correction", async () => {
    const { result } = await replay([
      discovery,
      read,
      close,
      { ...blank, calls: [call("search", { query: "Penwood" })] },
      { ...blank, answers: [{ key: "page", verdict: "not found", steps: [], looked: "Penwood minutes" }] },
      states,
      { findings: [{ ...issue, kind: "unsourced_detail", citations: [] }] },
    ]);
    expect(result.findings[0].suggestion).toBe("Find the source or attribute it.");
    expect(investigationToFlags(result, page)).toEqual([]);
  });
  it("rejects guessed refs, asks again about omissions and abstains on exhaustion", async () => {
    const { tools, requests, result } = await replay(
      [{ ...blank, calls: [call("read", { ref: "section:999" })] }, blank, blank, { findings: [] }],
      { maxTurns: 3 },
    );
    expect(tools.call).toHaveBeenCalledTimes(1);
    expect(requests[2].prompt).toContain("Outline meeting:2");
    expect(result.status).toBe("incomplete");
    expect(result.unmet).toContain("History Z-10-14");
    expect(result.unmet).toContain("Turn budget exhausted");
  });
  it("does not treat an open-ended reading as final without the look-ahead", async () => {
    const { result, requests } = await replay([
      discovery,
      read,
      { ...close, steps: [{ ...step, outcome: "reading" }] },
      blank,
      answer,
      blank,
      states,
      { findings: [] },
    ]);
    expect(requests[3].prompt).toContain("meetings from 2022-04-01 to 2023-04-01");
    expect(result.unmet).toContain("search from 2022-04-01 to 2023-04-01");
    expect(result.status).toBe("incomplete");
  });
  it("times out a stalled tool without calling a model", async () => {
    const { result, requests } = await replay([], {
      tools: { call: () => new Promise(() => {}) },
      timeoutMs: 10,
    });
    expect(requests).toHaveLength(0);
    expect(result.status).toBe("incomplete");
  });
  it("will not turn a not-found answer into a contradiction even with an unrelated verified citation", async () => {
    const { result } = await replay([
      discovery,
      read,
      close,
      { ...blank, calls: [call("search", { query: "Penwood" })] },
      { ...blank, answers: [{ key: "page", verdict: "not found", steps: [], looked: "Penwood minutes" }] },
      states,
      { findings: [issue] },
    ]);
    expect(result.status).toBe("incomplete");
    expect(result.findings).toHaveLength(0);
  });
  it("abstains on local failure or cancellation without retry or fallback", async () => {
    const { result, requests } = await replay([]);
    expect(result.status).toBe("incomplete");
    expect(requests).toHaveLength(1);
    const cancelled = await replay([], { signal: AbortSignal.abort() });
    expect(cancelled.tools.call).not.toHaveBeenCalled();
    expect(cancelled.result.unmet).toContain("Investigation deadline or cancellation");
  });
  it("takes a new bylaw lead into another topic and drafts a dated, unapproved toolbar edit", async () => {
    const ledger: string[] = [];
    const tools = {
      call: async (name: string, args: Record<string, unknown>) => {
        const event = String(args.topic ?? args.identifier ?? args.ref);
        ledger.push(event);
        if (event === "topic:1") return { topic: { title: "Penwood" }, rows: [{ ref: "item:1" }] };
        if (event === "item:1") return { ref: event, text: "Prepare Bylaw No. 1748. CARRIED." };
        if (event === "bylaw 1748") return { rows: [{ topic: "topic:55" }], total: 1 };
        if (event === "topic:55") return { topic: { title: "Bylaw 1748" }, rows: [{ ref: "motion:7" }] };
        if (event === "motion:7") return { ref: event, text: "Adopt Bylaw No. 1748. CARRIED." };
        throw Error("Unexpected call: " + name);
      },
    };
    const open = { what: "Find bylaw", why: "Outcome missing", status: "open", tried: "" };
    const then = {
      ...step,
      outcome: "directed",
      ref: "item:1",
      quote: "Prepare Bylaw No. 1748. CARRIED.",
      action: "Prepare Bylaw 1748",
      conditions: "",
    };
    const now = {
      ...step,
      id: "s2",
      outcome: "adopted",
      date: "2022-08-02",
      ref: "motion:7",
      quote: "Adopt Bylaw No. 1748. CARRIED.",
      action: "Council adopted Bylaw 1748.",
      conditions: "",
    };
    const { result, requests } = await replay(
      [
        { ...blank, calls: [call("read", { ref: "item:1" })] },
        {
          ...blank,
          steps: [then],
          leads: [open],
          identifiers: [{ identifier: "Bylaw No. 1748", where: "item:1" }],
          calls: [call("history", { identifier: "bylaw 1748" })],
        },
        { ...blank, calls: [call("topic", { topic: "topic:55" })] },
        { ...blank, calls: [call("read", { ref: "motion:7" })] },
        { ...blank, steps: [now], leads: [{ ...open, status: "followed", tried: "motion:7" }] },
        { ...blank, answers: [{ ...answer.answers[0], steps: ["s1", "s2"] }] },
        states,
        states,
        { findings: [{ ...issue, kind: "missing_outcome", citations: ["s1", "s2"] }] },
      ],
      { tools },
    );
    expect(result.unmet).toEqual([]);
    expect(ledger).toEqual(["topic:1", "item:1", "bylaw 1748", "topic:55", "motion:7"]);
    expect(requests[4].prompt).not.toContain(page.body);
    expect(requests[5].prompt).toContain(page.body);
    const flags = investigationToFlags(result, page);
    expect(flags).toHaveLength(1);
    expect(flags[0]).toMatchObject({
      key: null,
      verdict: null,
      research: { verified: true, ref: "motion:7", quote: now.quote },
    });
    expect(flags[0].fix).toContain(now.action);
    expect(flags[0].research?.explanation).toContain(then.quote);
    expect(investigationToFlags({ ...result, status: "incomplete" }, page)).toEqual([]);
    expect(investigationToFlags({ ...result, verification: [result.verification[0]] }, page)).toEqual([]);
    expect(investigationToFlags({ ...result, ledger: [] }, page)).toEqual([]);
  });
  it("suspends before tool batches and model calls, and cancels even if a yield stalls", async () => {
    const yieldToInteractive = vi.fn(async () => {});
    const { result, requests } = await replay([discovery, read, close, answer, states, { findings: [issue] }], {
      yieldToInteractive,
    });
    expect(yieldToInteractive).toHaveBeenCalledTimes(requests.length + 3);
    const [flag] = investigationToFlags(result, page);
    expect(flag).toMatchObject({
      verdict: null,
      key: null,
      excerpt: page.body,
      research: { verdict: "contradicted", verified: true, quote: step.quote },
    });
    const paused = await replay([], { yieldToInteractive: () => new Promise(() => {}), timeoutMs: 10 });
    expect(paused.result.status).toBe("incomplete");
    expect(paused.requests).toHaveLength(0);
    expect(paused.tools.call).not.toHaveBeenCalled();
  });
  it("coalesces identical reads but records every requested call in the ledger", async () => {
    const { result, tools, requests } = await replay([
      discovery,
      { ...read, calls: [...read.calls, ...read.calls] },
      close,
      answer,
      states,
      { findings: [issue] },
    ]);
    expect(result.ledger.filter((c) => c.name === "read")).toHaveLength(2);
    expect(requests[2].prompt.match(/Council April 1, 2022/g)).toHaveLength(1);
    expect(requests[2].prompt).toContain("Identical result already above");
    expect(result.ledger.at(-1)?.cached).toBe(true);
    expect(tools.call.mock.calls.filter((c) => c[0] === "read")).toHaveLength(1);
  });
  it("accepts OCR-joined THATCouncil in a read, but still requires the right figure", async () => {
    const tools = {
      call: async (name: string, args: Record<string, unknown>) => {
        if (name === "read") return { ref: args.ref, text: "THATCouncil approve 17 lots.\nCARRIED." };
        return { rows: [{ ref: "section:8" }] };
      },
    };
    const quoted = (n: number) => ({
      ...close,
      steps: [{ ...step, action: "Council approved 17 lots.", quote: "THAT Council approve " + n + " lots. CARRIED." }],
    });
    const { result, requests } = await replay([read, quoted(18), quoted(17), answer, states, { findings: [issue] }], {
      tools,
    });
    expect(requests[2].prompt).toContain("Read and quote verbatim");
    expect(result.status).toBe("complete");
    expect(result.verification).toEqual([{ id: "s1", ...states }]);
    expect(result.notes.steps[0].quote).toContain("17 lots");
  });
  it("blocks a carried recommendation to consider approval even if the model says approved", async () => {
    const proposed = { ...step, quote: "Council consider approving the conversion. CARRIED." };
    const tools = {
      call: async (name: string, args: Record<string, unknown>) => {
        if (name === "read") return { ref: args.ref, text: proposed.quote };
        return { rows: [{ ref: "section:8" }] };
      },
    };
    const { result } = await replay([read, { ...close, steps: [proposed] }, answer, { findings: [issue] }], { tools });
    expect(result.verification[0].verdict).toBe("only_proposes");
    expect(result.findings).toHaveLength(0);
    expect(result.status).toBe("incomplete");
  });
  it("does not let a filtered continuation discharge a full history obligation", async () => {
    const tools = {
      call: async (name: string, args: Record<string, unknown>) => {
        if (name === "topic") return { topic: { identifier: "Z-10-14" } };
        if (name === "history") return { rows: [], next: args.cursor ? null : "25" };
        throw Error("Unexpected");
      },
    };
    const { result } = await replay(
      [
        { ...blank, calls: [call("history", { identifier: "Z-10-14" })] },
        { ...blank, calls: [call("history", { identifier: "Z-10-14", cursor: "25", from: "2021-01-01" })] },
        { findings: [] },
      ],
      { tools, maxTurns: 2 },
    );
    expect(result.unmet).toContain("Continue history for Z-10-14 at cursor 25");
  });
});
