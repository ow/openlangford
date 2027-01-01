import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { ReadPage } from "~/services/page-check.server";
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
async function replay(replies: unknown[], options: InvestigationOptions = {}, input: ReadPage = page) {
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
  it("resolves selectors from a read, not a preview, and sends the verifier no adjacent text or topic title", async () => {
    const { result, requests } = await replay([
      discovery,
      read,
      { ...close, steps: [{ ...step, quote: "L3-L4" }] },
      answer,
      states,
      { findings: [issue] },
    ]);
    expect(result.status).toBe("complete");
    expect(result.notes.steps[0].quote).toBe("Approved with conditions. Registration.");
    expect(requests[2].prompt).toContain("L3: Approved with conditions.");
    expect(requests[4].prompt).not.toContain("Penwood");
    expect(requests[4].prompt).not.toContain("Council April 1");
    expect(requests[4].prompt).toContain("Approved with conditions. Registration.");
  });
  it("does not take a line from the wrong record, or use a neighbouring figure even if a model would approve", async () => {
    const tools = {
      call: async (name: string, args: Record<string, unknown>) => {
        if (name === "read")
          return {
            ref: args.ref,
            text: args.ref === "section:8" ? "Council approved 9.5." : "Council approved 12.14.",
          };
        return { rows: [{ ref: "section:8" }, { ref: "section:9" }] };
      },
    };
    const claim = (quote: string) => ({ ...close, steps: [{ ...step, action: "Council approved 12.14.", quote }] });
    const { result, requests } = await replay(
      [
        read,
        { ...read, calls: [call("read", { ref: "section:9" })] },
        { ...claim("L2"), status: "continue" },
        { ...claim("L1"), status: "continue" },
        { ...close, steps: [{ ...step, action: "Council approved 9.5.", quote: "L1", conditions: "" }] },
        answer,
        states,
        { findings: [] },
      ],
      { tools },
    );
    expect(requests[3].prompt).toContain("Read and quote verbatim");
    expect(requests[4].prompt).toContain("The quotation lacks 12.14");
    expect(result.status).toBe("complete");
    expect(result.notes.steps[0].quote).toBe("Council approved 9.5.");
    expect(requests.at(-2)?.prompt).not.toContain("12.14");
    expect(requests.at(-1)?.prompt).not.toContain("12.14");
  });
  it("doesn't treat a search for something else as looking for this claim", async () => {
    const none = { ...blank, answers: [{ key: "page", verdict: "not found", steps: [], looked: "Waterfront Park" }] };
    const { result, requests } = await replay([
      discovery,
      read,
      close,
      { ...blank, calls: [call("search", { query: "Waterfront Park" })] },
      none,
      none,
      states,
      { findings: [] },
    ]);
    expect(result.unmet).toContain("Answer page");
    expect(requests.at(-1)?.prompt).not.toContain("Waterfront Park");
  });
  it("requires the right entry meeting, complete pagination and a relevant read before accepting a negative search", async () => {
    for (const variant of ["valid", "wrong meeting", "truncated", "unread"]) {
      const tools = {
        call: async (name: string, args: Record<string, unknown>) => {
          if (name === "topic") return { rows: [{ meeting: "meeting:2", ref: "item:1" }] };
          if (name === "meeting_outline") return { rows: [{ ref: "meeting:3" }, { ref: "section:8" }] };
          if (name === "read") return { ref: args.ref, text: step.quote };
          if (name === "search")
            return {
              rows: [{ ref: variant === "unread" ? "section:9" : "section:8" }],
              next: variant === "truncated" ? "25" : null,
            };
          return { rows: [] };
        },
      };
      const none = {
        ...answer,
        answers: [...answer.answers, { key: "agenda-1", verdict: "not found", steps: [], looked: "Penwood" }],
      };
      const { result } = await replay(
        [
          discovery,
          read,
          close,
          {
            ...blank,
            calls: [
              call("search", { query: "Penwood", meeting: variant === "wrong meeting" ? "meeting:3" : "meeting:2" }),
            ],
          },
          none,
          ...(variant === "valid" ? [] : [none]),
          states,
          { findings: [] },
        ],
        { tools },
        { ...page, entries: [{ key: "agenda-1", text: "Penwood registration" }] },
      );
      if (variant === "valid") expect(result.status).toBe("complete");
      else expect(result.unmet).toContain("Answer agenda-1");
    }
  });
  it("can discharge a phase-one omission while checking page claims", async () => {
    const noHistory = { ...discovery, calls: [call("meeting_outline", { meeting: "meeting:2" })] };
    const { result } = await replay([
      noHistory,
      read,
      close,
      close,
      { ...blank, calls: [call("history", { identifier: "Z-10-14" })] },
      answer,
      states,
      { findings: [] },
    ]);
    expect(result.unmet).toEqual([]);
    expect(result.status).toBe("complete");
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
      pageDigest: result.pageDigest,
      research: { verified: false, ref: "motion:7", quote: now.quote },
    });
    expect(flags[0].fix).toContain(now.action);
    expect(flags[0].research?.explanation).toContain(then.quote);
    expect(investigationToFlags({ ...result, status: "incomplete" }, page)).toEqual([]);
    expect(investigationToFlags({ ...result, verification: [result.verification[0]] }, page)).toEqual([]);
    expect(investigationToFlags({ ...result, ledger: [] }, page)).toEqual([]);
    expect(investigationToFlags(result, { ...page, body: "Fixed after quick check" })).toEqual([]);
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
      research: { verdict: "contradicted", verified: false, quote: step.quote },
    });
    const paused = await replay([], { yieldToInteractive: () => new Promise(() => {}), wallTimeoutMs: 10 });
    expect(paused.result.status).toBe("incomplete");
    expect(paused.requests).toHaveLength(0);
    expect(paused.tools.call).not.toHaveBeenCalled();
  });
  it("charges interactive waits to the wall clock, not to the inference budget", async () => {
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const yieldToInteractive = vi
        .fn(async () => {})
        .mockImplementationOnce(async () => {
          now += 60_000;
        });
      const { result } = await replay([discovery, read, close, answer, states, { findings: [] }], {
        yieldToInteractive,
        timeoutMs: 10_000,
      });
      expect(result.status).toBe("complete");
      expect(result.timing).toEqual({ activeMs: 0, pausedMs: 60_000, wallMs: 60_000 });
    } finally {
      clock.mockRestore();
    }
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

// The two adoptions an earlier local run found and then dropped at verification, with the real minutes wording
// (shared/fixtures/legislative-decisions.json), and the controls that must not change.
describe("decisions the verifier used to drop", () => {
  const shared = JSON.parse(
    readFileSync(resolve(__dirname, "../../../../shared/fixtures/legislative-decisions.json"), "utf8"),
  ) as { blocks: { text: string }[] };
  const bylawsSection = shared.blocks[0].text; // June 6, 2022 minutes: 12.13 to 12.15 in one unattached section
  const millstreamMinutes = shared.blocks[2].text; // February 19, 2018 minutes
  const blindChecks = (requests: ProviderRequest[]) => requests.filter((r) => r.jsonSchema?.name === "matter_citation");
  const records = (texts: Record<string, string>, topic: unknown) => ({
    call: vi.fn(async (name: string, args: Record<string, unknown>) => {
      if (name === "topic") return topic;
      if (name === "read") return { ref: args.ref, text: texts[String(args.ref)] ?? "" };
      return { rows: Object.keys(texts).map((ref) => ({ ref })) };
    }),
  });
  const doesNot = { verdict: "does_not_state", reason: "Only dated adoption lines on bylaws prove adoption." };

  it("keeps the Bylaw 1748 adoption the minutes record, without asking a model whether minutes count", async () => {
    const tools = records(
      {
        "item:9001":
          "MOTION motion:9001: That the Committee recommend that Council direct staff to prepare a bylaw to amend the zoning designation of 2844 Millstream Avenue from RR2 to RM7A. | RESULT: CARRIED",
        "section:11626": millstreamMinutes,
      },
      { topic: { title: "2844 Millstream Avenue", identifier: null }, rows: [{ meeting: "meeting:500", ref: "item:9001" }] },
    );
    const proposal = {
      ...step,
      id: "s1",
      ref: "item:9001",
      date: "2017-11-14",
      body: "Planning, Zoning and Affordable Housing Committee",
      outcome: "recommended",
      action: "The committee recommended that Council direct staff to prepare a rezoning bylaw for 2844 Millstream Avenue.",
      conditions: "",
      quote:
        "That the Committee recommend that Council direct staff to prepare a bylaw to amend the zoning designation of 2844 Millstream Avenue from RR2 to RM7A. | RESULT: CARRIED",
    };
    const adoption = {
      ...step,
      id: "s2",
      ref: "section:11626",
      date: "2018-02-19",
      outcome: "adopted",
      action: "Council adopted Bylaw No. 1748.",
      conditions: "",
      quote: "That Council adopt Bylaw No. 1748. CARRIED.",
    };
    const input = { ...page, title: "2844 Millstream Avenue", heading: "2844 Millstream Avenue", body: "Proposed in November 2017. No decision recorded." };
    const { result, requests } = await replay(
      [
        {
          ...blank,
          status: "continue",
          identifiers: [{ identifier: "Bylaw 1748", where: "history" }],
          calls: [
            call("history", { identifier: "Bylaw 1748" }),
            call("decisions", { identifier: "Bylaw 1748" }),
            call("site", {}),
            call("meeting_outline", { meeting: "meeting:500" }),
          ],
        },
        { ...blank, status: "continue", calls: [call("read", { ref: "item:9001" }), call("read", { ref: "section:11626" })] },
        { ...blank, steps: [proposal, adoption] },
        { ...blank, answers: [{ key: "page", verdict: "stated differently", steps: ["s1", "s2"], looked: "" }] },
        states, // the committee recommendation: not a formal step on a bylaw, so a model still judges it
        { findings: [{ key: "page", kind: "missing_outcome", detail: "Council adopted the bylaw in February 2018.", citations: ["s1", "s2"] }] },
      ],
      { tools },
      input,
    );
    expect(result.unmet).toEqual([]);
    expect(result.status).toBe("complete");
    expect(result.verification).toEqual([
      { id: "s1", ...states },
      { id: "s2", verdict: "states", reason: expect.stringMatching(/^Rule:/) },
    ]);
    // Only the recommendation went to the blind check. The adoption was never put to a model, so the
    // reading that dropped it ("only dated adoption lines on bylaws prove adoption") cannot recur.
    expect(blindChecks(requests)).toHaveLength(1);
    expect(blindChecks(requests)[0].prompt).not.toContain("1748");
    expect(blindChecks(requests)[0].system).toContain("Minutes or a motion record showing a carried motion to adopt");
    expect(result.findings).toEqual([
      expect.objectContaining({
        kind: "missing_outcome",
        suggestion: "Link section:11626 and add this timeline step: 2018-02-19: Council adopted Bylaw No. 1748.",
      }),
    ]);
    expect(result.ledger.map((l) => l.name)).toEqual(expect.arrayContaining(["decisions", "site"]));
    // Still a proposal for an editor: the flag is unverified, bound to this page, and carries both dates.
    const [flag] = investigationToFlags(result, input);
    expect(flag.research).toMatchObject({ ref: "section:11626", verified: false });
    expect(flag.research?.explanation).toContain("2017-11-14 (item:9001)");
    expect(flag.research?.explanation).toContain("2018-02-19 (section:11626)");
  });

  it("keeps the Bylaw 2074 adoption when a condition from elsewhere is not in the quote, and stays incomplete", async () => {
    const tools = records(
      {
        "item:4204":
          "MOTION motion:8267: THAT Council consider adopting Road Closure Bylaw No. 2074, 2022 (639 & 641 Strandlund Avenue). | RESULT: CARRIED",
        "section:20857": bylawsSection,
      },
      { topic: { title: "Road Closure Bylaw No. 2074", identifier: "Bylaw 2074" }, rows: [{ meeting: "meeting:248", ref: "item:4204" }] },
    );
    const considered = {
      ...step,
      id: "s1",
      ref: "item:4204",
      date: "2022-06-06",
      outcome: "proposed",
      action: "Council carried a motion to consider adopting Road Closure Bylaw No. 2074.",
      conditions: "",
      quote: "THAT Council consider adopting Road Closure Bylaw No. 2074, 2022 (639 & 641 Strandlund Avenue). | RESULT: CARRIED",
    };
    const adopted = {
      ...step,
      id: "s2",
      ref: "section:20857",
      date: "2022-06-06",
      outcome: "adopted",
      action: "Council adopted Road Closure Bylaw No. 2074.",
      conditions: "The closure takes effect on deposit of the road closure plan at the Land Title Office.",
      quote: "THATCouncil adopt Bylaw No. 2074. Motion CARRIED",
    };
    const input = { ...page, title: "Strandlund", heading: "Strandlund", body: "Council considered adopting the bylaw." };
    const { result, requests } = await replay(
      [
        {
          ...blank,
          status: "continue",
          calls: [call("history", { identifier: "Bylaw 2074" }), call("meeting_outline", { meeting: "meeting:248" })],
        },
        { ...blank, status: "continue", calls: [call("read", { ref: "item:4204" }), call("read", { ref: "section:20857" })] },
        { ...blank, steps: [considered, adopted] },
        { ...blank, answers: [{ key: "page", verdict: "stated differently", steps: ["s1", "s2"], looked: "" }] },
        states, // the proposal, as a proposal
        doesNot, // the adoption together with the land-title condition: what the local run answered
        { findings: [{ key: "page", kind: "stale_status", detail: "The bylaw was adopted that night.", citations: ["s1", "s2"] }] },
      ],
      { tools },
      input,
    );
    // The adoption stands on its own quote; the condition is a separate, open claim.
    expect(result.verification).toEqual([
      { id: "s1", ...states },
      { id: "s2:condition", ...doesNot },
      { id: "s2", verdict: "states", reason: expect.stringContaining("The condition is not established by this quote.") },
    ]);
    const kept = result.notes.steps.find((s) => s.id === "s2");
    expect(kept).toMatchObject({ outcome: "adopted", conditions: "", date: "2022-06-06" });
    expect(result.notes.leads).toContainEqual(
      expect.objectContaining({ what: expect.stringContaining("Condition on s2: The closure takes effect"), status: "open" }),
    );
    expect(result.findings).toEqual([expect.objectContaining({ kind: "stale_status", citations: ["s1", "s2"] })]);
    expect(requests.at(-1)?.prompt).not.toContain("Land Title");
    // An open condition is unfinished work: the run is never reported complete, and offers no toolbar edit.
    expect(result.status).toBe("incomplete");
    expect(result.unmet).toContain("Unverified condition: s2");
    expect(investigationToFlags(result, input)).toEqual([]);
    // The neighbouring bylaws in the same section never became steps.
    expect(JSON.stringify(result.notes.steps)).not.toMatch(/2068|2077/);
  });

  it("still puts a decision with no bylaw or file to the model (WSPR 2020 budget)", async () => {
    const text = "That Council approve the amendment to the West Shore Parks and Recreation 2020 Budget. CARRIED.";
    const tools = records({ "section:8": text }, { topic: { title: "WSPR 2020 Budget", identifier: null }, rows: [{ meeting: "meeting:2", ref: "item:1" }] });
    const budget = { ...step, action: "Council approved the amendment to the WSPR 2020 budget.", conditions: "", quote: text, date: "2020-07-20" };
    const { result, requests } = await replay(
      [{ ...blank, status: "continue", calls: [call("meeting_outline", { meeting: "meeting:2" })] }, read, { ...blank, steps: [budget] }, answer, states, { findings: [] }],
      { tools },
    );
    expect(blindChecks(requests)).toHaveLength(1);
    expect(result.verification).toEqual([{ id: "s1", ...states }]);
    expect(result.status).toBe("complete");
  });

  it("does not let a permit at 3680 Trans-Canada Highway stand in for a purchase no record shows", async () => {
    const text = "THAT Council issue TUP 19-0007 to the City of Langford for a period of 3 years. Motion CARRIED.";
    const tools = records({ "section:8": text }, { topic: { title: "3680 Trans-Canada Highway", identifier: null }, rows: [{ meeting: "meeting:2", ref: "item:1" }] });
    const purchase = { ...step, action: "Council approved the City's purchase of the Trans-Canada Highway lot.", conditions: "", quote: text, date: "2019-08-19" };
    const { result, requests } = await replay(
      [
        { ...blank, status: "continue", calls: [call("meeting_outline", { meeting: "meeting:2" })] },
        read,
        { ...blank, steps: [purchase] },
        answer,
        { verdict: "does_not_state", reason: "The passage issues a permit." },
        { findings: [{ ...issue, detail: "The City bought the lot." }] },
      ],
      { tools },
    );
    expect(blindChecks(requests)).toHaveLength(1); // the rules prove nothing here, so the blind check decides
    expect(result.verification).toEqual([{ id: "s1", verdict: "does_not_state", reason: "The passage issues a permit." }]);
    expect(result.findings).toEqual([]);
    expect(result.status).toBe("incomplete");
  });

  // Owen's review of #143, run against the production census: carried motions the first rules read as adoptions.
  const crdConsent =
    'THAT Council consent to the Capital Regional District Board adopting Bylaw No. 4719, "Traffic Safety Commission Establishment Bylaw No. 1, 1990, Amendment Bylaw No. 5, 2025". | RESULT: CARRIED';
  const one = (ref: string, text: string, title: string) =>
    records({ [ref]: text }, { topic: { title, identifier: null }, rows: [{ meeting: "meeting:2", ref: "item:1" }] });
  const outline = { ...blank, status: "continue", calls: [call("meeting_outline", { meeting: "meeting:2" })] };
  const reads = (...refs: string[]) => ({ ...blank, status: "continue", calls: refs.map((ref) => call("read", { ref })) });

  it("rejects consent to a CRD bylaw as Council's adoption by rule, and never asks a model (motion 3146)", async () => {
    const tools = one("item:3146", "MOTION motion:3146: " + crdConsent, "Traffic Safety Commission");
    const claimed = { ...step, ref: "item:3146", date: "2025-06-16", outcome: "adopted", action: "Council adopted Bylaw No. 4719.", conditions: "", quote: crdConsent };
    const { result, requests } = await replay(
      [
        outline,
        reads("item:3146"),
        { ...blank, steps: [claimed] },
        answer,
        // No blind check is queued: a model that would call this an adoption is never asked.
        { findings: [{ key: "page", kind: "missing_outcome", detail: "Council adopted Bylaw 4719.", citations: ["s1"] }] },
      ],
      { tools },
    );
    expect(blindChecks(requests)).toHaveLength(0);
    expect(result.verification).toEqual([
      { id: "s1", verdict: "does_not_state", reason: "Rule: Council consented to another body's bylaw. It did not adopt one." },
    ]);
    expect(result.findings).toEqual([]);
    expect(result.status).toBe("incomplete");
    expect(result.unmet).toContain("Unverified citation: s1");
    expect(investigationToFlags(result, page)).toEqual([]);
  });

  it("rejects adoption named as a deadline or a later event by rule (motions 2547 and 4189)", async () => {
    const agreement =
      "THAT Council approve the Mantle Heights DCC Agreement No. CON24-0019 and authorize the Mayor and CAO, or Corporate Officer, to execute the agreement after adoption of Bylaw No. 2143, 2024. | RESULT: CARRIED";
    const deadline = "That Council require that all invasive species be removed from the lands within one year of adoption of Bylaw No. 2028. | RESULT: CARRIED";
    const tools = records(
      { "item:2547": "MOTION motion:2547: " + agreement, "item:4189": "MOTION motion:4189: " + deadline },
      { topic: { title: "Mantle Heights", identifier: null }, rows: [{ meeting: "meeting:2", ref: "item:1" }] },
    );
    const adopted = (id: string, ref: string, n: number, quote: string) => ({
      ...step,
      id,
      ref,
      date: "2024-03-04",
      outcome: "adopted",
      action: `Council adopted Bylaw No. ${n}.`,
      conditions: "",
      quote,
    });
    const { result, requests } = await replay(
      [
        outline,
        reads("item:2547", "item:4189"),
        { ...blank, steps: [adopted("s1", "item:2547", 2143, agreement), adopted("s2", "item:4189", 2028, deadline)] },
        { ...blank, answers: [{ key: "page", verdict: "stated differently", steps: ["s1", "s2"], looked: "" }] },
        { findings: [] },
      ],
      { tools },
    );
    expect(blindChecks(requests)).toHaveLength(0);
    expect(result.verification).toEqual([
      { id: "s1", verdict: "does_not_state", reason: expect.stringMatching(/^Rule:/) },
      { id: "s2", verdict: "does_not_state", reason: expect.stringMatching(/^Rule:/) },
    ]);
    expect(result.status).toBe("incomplete");
  });

  it("verifies only the adoption in a statement that also asserts a registration, and stays incomplete", async () => {
    const tools = one("section:20857", bylawsSection, "Strandlund");
    const compound = {
      ...step,
      ref: "section:20857",
      date: "2022-06-06",
      outcome: "adopted",
      action: "Council adopted Road Closure Bylaw No. 2074 and Bylaw No. 2077, and the closure plan was registered at the Land Title Office.",
      conditions: "",
      // A wide quote that holds both numbers: 12.14 adopts 2074, 12.15 only gives 2077 its readings.
      quote: bylawsSection.slice(bylawsSection.indexOf("THATCouncil"), bylawsSection.indexOf("12.16")).trim(),
    };
    const input = { ...page, title: "Strandlund", heading: "Strandlund", body: "Council considered adopting the bylaw." };
    const { result, requests } = await replay(
      [
        outline,
        reads("section:20857"),
        { ...blank, steps: [compound] },
        answer,
        { findings: [{ key: "page", kind: "stale_status", detail: "The bylaw was adopted that night.", citations: ["s1"] }] },
      ],
      { tools },
      input,
    );
    expect(blindChecks(requests)).toHaveLength(0);
    expect(result.verification).toEqual([{ id: "s1", verdict: "states", reason: expect.stringMatching(/^Rule:/) }]);
    // The step that goes forward says what the quote proves and nothing else.
    const kept = result.notes.steps.find((s) => s.id === "s1");
    expect(kept?.action).toBe("Council adopted Bylaw 2074.");
    expect(requests.at(-1)?.prompt).not.toMatch(/adopted[^"]*2077|registered|Land Title/);
    const lead = result.notes.leads.find((l) => l.what.startsWith("Unproved part of s1:"));
    expect(lead).toMatchObject({ status: "open", tried: "section:20857" });
    expect(lead?.why).toContain("Bylaw 2077, which the quote does not record this step on");
    expect(lead?.why).toContain('"registered"');
    // The proven adoption is kept as a finding; the run is not clean and offers no toolbar edit.
    expect(result.findings).toEqual([
      expect.objectContaining({ kind: "stale_status", citations: ["s1"], suggestion: expect.stringContaining("2022-06-06: Council adopted Bylaw 2074.") }),
    ]);
    expect(result.unmet).toContain("Unverified assertion: s1");
    expect(result.status).toBe("incomplete");
    expect(investigationToFlags(result, input)).toEqual([]);
  });

  it("keeps a proven adoption when the earlier direction cited beside it fails (2148/2150 Millstream, Bylaw 1719)", async () => {
    // The shape of the run on section 6008; the wording here is synthetic.
    const minutes = "BYLAW NO. 1719 (ADOPTION)\nMOVED BY: COUNCILLOR WADE\nSECONDED: COUNCILLOR SEATON\n\nThat Council adopt Bylaw No. 1719.\n\nCARRIED.";
    const tools = records(
      {
        "item:9100":
          "MOTION motion:9100: That Council direct staff to work with the owner of 2148 and 2150 Millstream Road on frontage improvements. | RESULT: CARRIED",
        "section:6008": minutes,
      },
      { topic: { title: "2148 and 2150 Millstream Road", identifier: null }, rows: [{ meeting: "meeting:2", ref: "item:9100" }] },
    );
    const direction = {
      ...step,
      id: "s1",
      ref: "item:9100",
      date: "2017-06-19",
      outcome: "directed",
      action: "Council directed staff to prepare a rezoning bylaw for 2148 and 2150 Millstream Road.",
      conditions: "",
      quote: "That Council direct staff to work with the owner of 2148 and 2150 Millstream Road on frontage improvements. | RESULT: CARRIED",
    };
    const adoption = {
      ...step,
      id: "s2",
      ref: "section:6008",
      date: "2018-01-15",
      outcome: "adopted",
      action: "Council adopted Bylaw No. 1719.",
      conditions: "",
      quote: "That Council adopt Bylaw No. 1719.\n\nCARRIED.",
    };
    const input = { ...page, title: "2148 and 2150 Millstream Road", heading: "2148 and 2150 Millstream Road", body: "Rezoning proposed in 2017." };
    const inadequate = { verdict: "does_not_state", reason: "The quote is about frontage improvements, not a rezoning bylaw." };
    const { result, requests } = await replay(
      [
        outline,
        reads("item:9100", "section:6008"),
        { ...blank, steps: [direction, adoption] },
        { ...blank, answers: [{ key: "page", verdict: "stated differently", steps: ["s1", "s2"], looked: "" }] },
        inadequate, // the unrelated 2017 direction, judged by the model
        { findings: [{ key: "page", kind: "missing_outcome", detail: "Council adopted the bylaw in January 2018.", citations: ["s1", "s2"] }] },
      ],
      { tools },
      input,
    );
    expect(blindChecks(requests)).toHaveLength(1);
    expect(result.verification).toEqual([
      { id: "s1", ...inadequate },
      { id: "s2", verdict: "states", reason: expect.stringMatching(/^Rule:/) },
    ]);
    // The failed citation never reaches the judge, and the adoption is not discarded with it.
    expect(requests.at(-1)?.prompt).not.toContain("frontage");
    expect(result.findings).toEqual([
      expect.objectContaining({
        kind: "missing_outcome",
        citations: ["s2"],
        suggestion: "Link section:6008 and add this timeline step: 2018-01-15: Council adopted Bylaw No. 1719.",
      }),
    ]);
    // Incomplete, with each gap named; never reported clean and never turned into an edit.
    expect(result.status).toBe("incomplete");
    expect(result.unmet).toEqual(
      expect.arrayContaining([
        "Unverified citation: s1",
        "Answer keeps only its verified steps: page",
        "Finding keeps only its verified citations: missing_outcome page",
      ]),
    );
    expect(investigationToFlags(result, input)).toEqual([]);
  });

  it("does not take a FIRST READING heading over a motion to adopt as proof, even when the quote omits the heading (section 42150)", async () => {
    const record = (shared as unknown as { records: { text: string }[] }).records[0].text;
    const tools = one("section:42150", record, "Zoning Amendment No. 443");
    const claimed = { ...step, ref: "section:42150", date: "2015-09-08", outcome: "adopted", action: "Council adopted Bylaw No. 1596.", conditions: "", quote: "That Council adopt Bylaw No. 1596.\n\nCARRIED." };
    const { result, requests } = await replay(
      [outline, reads("section:42150"), { ...blank, steps: [claimed] }, answer, { findings: [] }],
      { tools },
    );
    expect(blindChecks(requests)).toHaveLength(0);
    expect(result.verification).toEqual([
      { id: "s1", verdict: "does_not_state", reason: expect.stringContaining("The record disagrees with itself: the heading over this motion says FIRST READING") },
    ]);
    expect(result.notes.leads).toContainEqual(expect.objectContaining({ status: "open", why: expect.stringContaining("An editor has to settle it.") }));
    expect(result.status).toBe("incomplete");
  });

  it("refuses the October 2015 rows of Bylaw 1596 by rule, from the stored minutes and from the motion row (section 42150, motion 7188)", async () => {
    const stored = (shared as unknown as { records: { name: string; text: string }[] }).records.find((r) => r.name.startsWith("Section 42150"))!.text;
    // The item record as the read tool prints it: the title, with its stage, is the first line and is never quotable.
    const item = 'Agenda item 17188: j) Bylaw No. 1596 (FIRST READING) (Regular Council, 2015-10-19)\nMOTION motion:7188: That Council adopt Bylaw No. 1596. | RESULT: CARRIED';
    const tools = records({ "section:42150": stored, "item:17188": item }, { topic: { title: "Bylaw No. 1596", identifier: null }, rows: [{ meeting: "meeting:2", ref: "item:1" }] });
    const claimed = (id: string, ref: string, quote: string) => ({ ...step, id, ref, date: "2015-10-19", outcome: "adopted", action: "Council adopted Bylaw No. 1596.", conditions: "", quote });
    const { result, requests } = await replay(
      [
        outline,
        reads("section:42150", "item:17188"),
        { ...blank, steps: [claimed("s1", "section:42150", "That Council adopt Bylaw No. 1596.\n\n**Carried.**"), claimed("s2", "item:17188", "That Council adopt Bylaw No. 1596. | RESULT: CARRIED")] },
        { ...blank, answers: [{ key: "page", verdict: "stated differently", steps: ["s1", "s2"], looked: "" }] },
        { findings: [{ key: "page", kind: "missing_outcome", detail: "Council adopted the bylaw in October 2015.", citations: ["s1", "s2"] }] },
      ],
      { tools },
    );
    expect(blindChecks(requests)).toHaveLength(0);
    const conflict = { verdict: "does_not_state", reason: expect.stringContaining("the heading over this motion says FIRST READING") };
    expect(result.verification).toEqual([{ id: "s1", ...conflict }, { id: "s2", ...conflict }]);
    expect(result.findings).toEqual([]);
    expect(result.status).toBe("incomplete");
    expect(investigationToFlags(result, page)).toEqual([]);
  });

  it("does not let two motions filed under one item prove each other's bylaw (July 18, 2022: motions 8283 and 8288 under item 3236)", async () => {
    // From the production census review: item 3236, titled for Bylaw 2025, holds motion 8283 on Bylaw 2022 and motion
    // 8288 on Bylaw 2025, both carried. The ids and the filing are the review's; the title and wording are made up.
    const rescind = "That Council rescind first, second and third readings of Bylaw No. 2022; AND THAT Council give Bylaw No. 2022 first, second and third readings as amended.";
    const readings = "That Council give Bylaw No. 2025 first, second and third readings.";
    const item =
      'Agenda item 3236: 13.3 BYLAW NO. 2025 "Road Regulation Bylaw No. 2021, Amendment No. 1, Bylaw No. 2025, 2022" (FIRST, SECOND AND THIRD READINGS) (Regular Council, 2022-07-18)\n' +
      `MOTION motion:8283: ${rescind} | RESULT: CARRIED\nMOTION motion:8288: ${readings} | RESULT: CARRIED`;
    const tools = records({ "item:3236": item }, { topic: { title: "Road Regulation Bylaw amendment", identifier: null }, rows: [{ meeting: "meeting:2", ref: "item:1" }] });
    const claimed = (id: string, action: string, quote: string) => ({ ...step, id, ref: "item:3236", date: "2022-07-18", outcome: "reading", action, conditions: "", quote: `${quote} | RESULT: CARRIED` });
    const { result, requests } = await replay(
      [
        outline,
        reads("item:3236"),
        {
          ...blank,
          steps: [
            claimed("s1", "Council gave Bylaw No. 2025 first, second and third readings.", rescind), // the motion on Bylaw 2022
            claimed("s2", "Council gave Bylaw No. 2022 first, second and third readings.", readings), // the motion on Bylaw 2025
            claimed("s3", "Council gave Bylaw No. 2025 first, second and third readings.", readings),
            claimed("s4", "Council gave Bylaw No. 2022 first, second and third readings.", rescind),
          ],
        },
        blank, // told that s1 and s2 were not accepted, it has nothing to add
        { ...blank, answers: [{ key: "page", verdict: "stated differently", steps: ["s1", "s2", "s3", "s4"], looked: "" }] },
        blank,
        { findings: [] },
      ],
      { tools },
    );
    // A step whose quotation lacks the bylaw it names is not accepted at all, so it is never verified by a rule or
    // a model. No model is asked whether a motion on one bylaw proves a step on the other.
    expect(blindChecks(requests)).toHaveLength(0);
    expect(result.notes.steps.map((s) => s.id)).toEqual(["s3", "s4"]);
    expect(result.verification).toEqual([
      { id: "s3", verdict: "states", reason: expect.stringMatching(/^Rule:/) },
      // The motion on Bylaw 2022 still proves its own readings, though the item's title names only Bylaw 2025.
      { id: "s4", verdict: "states", reason: expect.stringMatching(/^Rule:/) },
    ]);
    expect(result.unmet).toEqual(expect.arrayContaining([expect.stringContaining("The quotation lacks 2025"), expect.stringContaining("The quotation lacks 2022")]));
    expect(result.status).toBe("incomplete");
  });

  it("refuses the same motion when the item's motions are read on their own and the title comes beside the text", async () => {
    // read(ref, part:"motions") returns only the motion lines; the item's title is a separate field of the result.
    const tools = {
      call: vi.fn(async (name: string, args: Record<string, unknown>) => {
        if (name === "topic") return { topic: { title: "Bylaw No. 1596", identifier: null }, rows: [{ meeting: "meeting:2", ref: "item:1" }] };
        if (name === "read")
          return { ref: args.ref, title: "j) Bylaw No. 1596 (FIRST READING)", text: "MOTION motion:7188: That Council adopt Bylaw No. 1596. | RESULT: CARRIED" };
        return { rows: [{ ref: "item:17188" }] };
      }),
    };
    const claimed = { ...step, ref: "item:17188", date: "2015-10-19", outcome: "adopted", action: "Council adopted Bylaw No. 1596.", conditions: "", quote: "That Council adopt Bylaw No. 1596. | RESULT: CARRIED" };
    const { result, requests } = await replay(
      [outline, { ...blank, status: "continue", calls: [call("read", { ref: "item:17188", part: "motions" })] }, { ...blank, steps: [claimed] }, answer, { findings: [] }],
      { tools },
    );
    expect(blindChecks(requests)).toHaveLength(0);
    expect(result.verification).toEqual([
      { id: "s1", verdict: "does_not_state", reason: expect.stringContaining("the heading over this motion says FIRST READING") },
    ]);
    expect(result.status).toBe("incomplete");
  });
});
