import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { ReadPage } from "~/services/page-check.server";
import type { ProviderRequest } from "~/services/ai/providers/types";
import { RecordsUnavailable } from "~/services/matter-tools.server";
import { STUDIO_MODEL } from "~/services/ai/providers/studio.server";
import { runWithAiRequestContext } from "~/services/ai/usage-sink.server";
import {
  belongsElsewhere,
  investigateMatter,
  investigationGaps,
  investigationReport,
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
    // Whether the page's own words are out of date is answered whenever it is asked: here, that its summary is.
    if (req.jsonSchema?.name === "matter_page_words")
      return { text: JSON.stringify({ verdict: "out_of_date", words: input.body, reason: "" }), inputTokens: 1, outputTokens: 1 };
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
    expect(result.unmet).toContain("Answer page: not found, without a search after QUESTIONS that covers it and is copied into looked");
    expect(requests.at(-1)?.prompt).not.toContain("Waterfront Park");
  });
  it("is told what is still open each time it stops with less left, and says why each remaining statement is open", async () => {
    const entries = [
      { key: "agenda-1", text: "Penwood registration" },
      { key: "agenda-2", text: "Penwood approval" },
      { key: "mention-7", text: "Discussed in another item: Harbour Road paving" },
    ];
    // Items 1 and 2 are this topic's, at the meeting whose minutes are section 8. Item 7 is another meeting's.
    const tools = {
      call: async (name: string, args: Record<string, unknown>) => {
        if (name === "topic")
          return { topic: { title: "Penwood", identifier: "Z-10-14" }, rows: [{ meeting: "meeting:2", ref: "item:1" }, { meeting: "meeting:2", ref: "item:2" }], links: [{ ref: "item:7" }] };
        if (name === "read")
          return args.ref === "item:7"
            ? { ref: args.ref, meeting: "meeting:5", text: "Council April 8, 2022. Harbour Road. Approved with conditions. Registration." }
            : { ref: args.ref, meeting: "meeting:2", text: "Council April 1, 2022. Penwood. Approved with conditions. Registration." };
        if (name === "cited_item") return { item: String(args.ref).startsWith("item:") ? args.ref : null };
        return { rows: [{ ref: "section:8" }] };
      },
    };
    const says = (...keys: string[]) => ({
      ...blank,
      answers: keys.map((key) => ({ key, verdict: "stated", steps: [key === "mention-7" ? "s7" : "s1"], looked: "" })),
    });
    const paving = { ...step, id: "s7", ref: "item:7", date: "2022-04-08" };
    // It stops four times with statements open. Each stop leaves fewer, so it is asked again and ends complete.
    const whole = await replay(
      [discovery, read, close, blank, says("page"), says("agenda-1"), says("agenda-2"),
        { ...blank, status: "continue", calls: [call("read", { ref: "item:7" })] }, { ...blank, steps: [paving], ...{ answers: says("mention-7").answers } },
        states, states, { findings: [] }],
      { tools },
      { ...page, entries },
    );
    expect(whole.result.status).toBe("complete");
    // Each entry is put with the record it rests on, and what is open is named with what it still needs.
    expect(whole.requests[4].prompt).toContain('{"key":"mention-7","text":"Discussed in another item: Harbour Road paving","record":"item:7"}');
    expect(whole.requests[5].prompt).toContain('"outstanding":["Answer agenda-1: not answered (its record is item:1)","Answer agenda-2: not answered (its record is item:2)","Answer mention-7: not answered (its record is item:7)"]');
    // An entry answered from another item's record is not answered: citing any step does not close the question.
    const borrowed = await replay(
      [discovery, read, close, blank, says("page", "agenda-1", "agenda-2"), { ...blank, status: "continue", calls: [call("read", { ref: "item:7" })] },
        { ...blank, steps: [paving], answers: [{ key: "mention-7", verdict: "stated", steps: ["s1"], looked: "" }, { key: "agenda-2", verdict: "stated", steps: ["s7"], looked: "" }] },
        states, states, { findings: [] }],
      { tools },
      { ...page, entries },
    );
    expect(borrowed.result.status).toBe("incomplete");
    expect(borrowed.result.unmet).toEqual([
      "Answer agenda-2: cites no record of this entry's own: read item:2 and cite what it says",
      "Answer mention-7: cites no record of this entry's own: read item:7 and cite what it says",
    ]);
    expect(investigationGaps(borrowed.result.unmet)).toEqual([
      "One context entry (a mention in another item, or a related topic) was not checked against its own record.",
      "One timeline entry was answered from a record that is not its own.",
    ]);
    // Stopping twice with the same statements open ends the run, and each is named with its reason.
    const stuck = await replay(
      [discovery, read, close, blank, says("page"), { ...blank, answers: [{ key: "agenda-1", verdict: "stated", steps: [], looked: "" }] },
        states, { findings: [] }],
      { tools },
      { ...page, entries: entries.slice(0, 2) },
    );
    expect(stuck.result.status).toBe("incomplete");
    expect(stuck.result.unmet).toEqual(["Answer agenda-1: no step cited", "Answer agenda-2: not answered (its record is item:2)"]);
    expect(investigationGaps(stuck.result.unmet)).toEqual([
      "One statement on the page was not answered before it stopped.",
      "One statement on the page was answered without a record it had read and quoted.",
    ]);
  });
  it("counts a paged lookup as unread until its last page is fetched, and not after", async () => {
    const tools = {
      call: async (name: string, args: Record<string, unknown>) => {
        if (name === "topic") return { topic: { title: "Penwood", identifier: "Z-10-14" }, rows: [{ meeting: "meeting:2", ref: "item:1" }] };
        if (name === "read") return { ref: args.ref, text: "Council April 1, 2022. Penwood. Approved with conditions. Registration." };
        if (name === "history") return { rows: [{ ref: "section:8" }], next: args.cursor === "50" ? null : args.cursor === "25" ? "50" : "25" };
        return { rows: [{ ref: "section:8" }] };
      },
    };
    const more = (cursor: string) => ({ ...blank, status: "continue", calls: [call("history", { identifier: "file Z-10-14", cursor })] });
    // It reads one further page and stops: the page after that is still unread, and the run says so.
    const partial = await replay([discovery, read, more("25"), close, blank, answer, blank, states, { findings: [] }], { tools });
    expect(partial.result.unmet).toEqual(["Continue history for file Z-10-14 at cursor 50"]);
    expect(investigationGaps(partial.result.unmet)).toEqual(["One search returned more results than it read."]);
    // Read to the last page, nothing is left over from the earlier pages.
    const whole = await replay([discovery, read, more("25"), more("50"), close, answer, states, { findings: [] }], { tools });
    expect(whole.result.unmet).toEqual([]);
    expect(whole.result.status).toBe("complete");
  });
  it("says so when the records database did not answer a lookup, and forgets it once the lookup is answered", async () => {
    const make = (failures: number) => {
      let left = failures;
      return {
        call: async (name: string, args: Record<string, unknown>) => {
          if (name === "topic") return { topic: { title: "Penwood", identifier: "Z-10-14" }, rows: [{ meeting: "meeting:2", ref: "item:1" }] };
          if (name === "meeting_outline" && left-- > 0) throw new RecordsUnavailable("canceling statement due to statement timeout");
          if (name === "read") return { ref: args.ref, text: "Council April 1, 2022. Penwood. Approved with conditions. Registration." };
          return { rows: [{ ref: "section:8" }] };
        },
      };
    };
    const outline = { ...blank, status: "continue", calls: [call("meeting_outline", { meeting: "meeting:2" })] };
    // Never answered: the run is incomplete for that reason, in words that do not blame the request.
    const down = await replay([discovery, read, close, blank, answer, blank, states, { findings: [] }], { tools: make(9) });
    expect(down.requests[1].prompt).toContain("The records database did not answer in time, twice. The request was not wrong");
    expect(down.result.status).toBe("incomplete");
    expect(down.result.unmet).toEqual(["Unanswered lookup: meeting_outline meeting:2", "Outline meeting:2"]);
    expect(investigationGaps(down.result.unmet)).toEqual([
      "The records database did not answer one lookup (meeting_outline meeting:2) in time, so those records were not read.",
      "It did not read the whole agenda of one filed meeting.",
    ]);
    // Answered when asked again: nothing is left of the first failure.
    const back = await replay([discovery, read, outline, close, answer, states, { findings: [] }], { tools: make(1) });
    expect(back.result.unmet).toEqual([]);
    expect(back.result.status).toBe("complete");
  });
  it("asks for a bylaw's history by the bylaw, and does not take the number alone for it", async () => {
    const bylawPage = { ...page, title: "Penwood rezoning (Bylaw No. 2011)", heading: "Penwood rezoning (Bylaw No. 2011)" };
    const tools = {
      call: vi.fn(async (name: string, args: Record<string, unknown>) => {
        if (name === "topic") return { topic: { title: "Penwood rezoning (Bylaw No. 2011)", identifier: "Z-10-14" }, rows: [{ meeting: "meeting:2", ref: "item:1", title: "Bylaw No. 2011 (FIRST READING)" }] };
        if (name === "read") return { ref: args.ref, text: "Council April 1, 2022. Penwood. Approved with conditions. Registration." };
        return { rows: [{ ref: "section:8" }] };
      }),
    };
    const first = (identifier: string) => ({ ...blank, status: "continue", identifiers: [{ identifier: "2011", where: "item title" }],
      calls: [call("history", { identifier: "file Z-10-14" }), call("history", { identifier }), call("meeting_outline", { meeting: "meeting:2" })] });
    // What the investigator is told: the word and the number together, in the tool's own example and in the advice.
    const told = await replay([first("Bylaw 2011"), read, close, answer, states, { findings: [] }], { tools }, bylawPage);
    expect(told.requests[0].system).toContain('history(identifier:"Bylaw 2074" | "TUP 19-0007" | "721 Station")');
    expect(told.requests[0].system).toContain('For a bylaw, call history with the word and the number together, as in "Bylaw 2074". Never the number alone');
    expect(told.requests[0].system).not.toContain("number alone.");
    // The number it noted on its own is kept as this topic's bylaw, and the lookup made for the bylaw settles it.
    expect(told.result.notes.identifiers.map((i) => i.identifier)).toEqual(["Z-10-14", "Bylaw 2011"]);
    expect(told.result.unmet).toEqual([]);
    // Looked up by the digits alone, the bylaw's history is still owed, and the reminder names it as the bylaw.
    const bare = await replay([first("2011"), read, close, blank, answer, blank, states, { findings: [] }], { tools }, bylawPage);
    expect(bare.requests[1].prompt).toContain('"History Bylaw 2011"');
    expect(bare.result.unmet).toEqual(["History Bylaw 2011"]);
    expect(investigationGaps(bare.result.unmet)).toEqual(["It did not look up every record that names Bylaw 2011."]);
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
      else expect(result.unmet.some((u) => u.startsWith("Answer agenda-1: "))).toBe(true);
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
        if (name === "cited_item") return { item: "item:70" };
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
    // An unfinished run keeps a finding its own citations prove; the report says what was left undone.
    expect(investigationToFlags({ ...result, status: "incomplete", unmet: ["Follow or close: another lead"] }, page)).toEqual(flags);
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
        // The library here proves no agenda item for the unattached minutes, so which item is left to a person.
        suggestion: "Add this timeline step, recorded in section:11626: 2018-02-19: Council adopted Bylaw No. 1748.",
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
      // The unattached minutes could not be placed under an item here, so the status finding rests on the page's own words.
      { id: "page:s2", verdict: "states", reason: "The page says: Council considered adopting the bylaw." },
    ]);
    const kept = result.notes.steps.find((s) => s.id === "s2");
    expect(kept).toMatchObject({ outcome: "adopted", conditions: "", date: "2022-06-06" });
    expect(result.notes.leads).toContainEqual(
      expect.objectContaining({ what: expect.stringContaining("Condition on s2: The closure takes effect"), status: "open" }),
    );
    expect(result.findings).toEqual([expect.objectContaining({ kind: "stale_status", citations: ["s1", "s2"] }),
      // The adoption itself, which no agenda item could be proved to record: reported with its source, never a flag.
      expect.objectContaining({ kind: "missing_outcome", citations: ["s2"], suggestion: "", observed: expect.stringContaining("Fix has no timeline entry to add for this") })]);
    expect(requests.at(-1)?.prompt).not.toContain("Land Title");
    // An open condition is unfinished work: the run is never reported complete. The adoption its own quote proves
    // is still offered to the editor, without the condition.
    expect(result.status).toBe("incomplete");
    expect(result.unmet).toContain("Unverified condition: s2");
    const [flag, ...others] = investigationToFlags(result, input);
    expect(others).toEqual([]);
    expect(flag).toMatchObject({ source: "investigation", finding: "stale_status", verdict: null, research: { verified: false } });
    expect(flag.fix).toContain("2022-06-06");
    expect(JSON.stringify(flag)).not.toMatch(/Land Title|takes effect/);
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
    expect(result.verification).toEqual([{ id: "s1", verdict: "states", reason: expect.stringMatching(/^Rule:/) },
      { id: "page:s1", verdict: "states", reason: "The page says: Council considered adopting the bylaw." }]);
    // The step that goes forward says what the quote proves and nothing else.
    const kept = result.notes.steps.find((s) => s.id === "s1");
    expect(kept?.action).toBe("Council adopted Bylaw 2074.");
    expect(requests.at(-1)?.prompt).not.toMatch(/adopted[^"]*2077|registered|Land Title/);
    const lead = result.notes.leads.find((l) => l.what.startsWith("Unproved part of s1:"));
    expect(lead).toMatchObject({ status: "open", tried: "section:20857" });
    expect(lead?.why).toContain("Bylaw 2077, which the quote does not record this step on");
    expect(lead?.why).toContain('"registered"');
    // The proven adoption is kept as a finding and offered to the editor; the run is not clean, and the second
    // bylaw and the registration the quote does not prove are in neither.
    expect(result.findings).toEqual([
      expect.objectContaining({ kind: "stale_status", citations: ["s1"], suggestion: expect.stringContaining("2022-06-06: Council adopted Bylaw 2074.") }),
    ]);
    expect(result.unmet).toContain("Unverified assertion: s1");
    expect(result.status).toBe("incomplete");
    const offered = investigationToFlags(result, input);
    expect(offered).toHaveLength(1);
    expect(offered[0].fix).toContain("2022-06-06: Council adopted Bylaw 2074.");
    expect(JSON.stringify(offered)).not.toMatch(/adopted[^"]*2077|registered|Land Title/);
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
        suggestion: "Add this timeline step, recorded in section:6008: 2018-01-15: Council adopted Bylaw No. 1719.",
      }),
    ]);
    // Incomplete, with each gap named and never reported clean. The adoption is offered on its own proof.
    expect(result.status).toBe("incomplete");
    expect(result.unmet).toEqual(
      expect.arrayContaining([
        "Unverified citation: s1",
        "Answer keeps only its verified steps: page",
        "Finding keeps only its verified citations: missing_outcome page",
      ]),
    );
    expect(investigationToFlags(result, input)).toEqual([
      expect.objectContaining({
        key: null, verdict: null, source: "investigation", finding: "missing_outcome",
        research: expect.objectContaining({ ref: "section:6008", verified: false, sources: [expect.objectContaining({ date: "2018-01-15", ref: "section:6008" })] }),
      }),
    ]);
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

// What the review toolbar is handed after Check. The records and wording are synthetic; the shapes are the ones the
// evaluation found on real pages.
describe("the handoff to the review toolbar", () => {
  /** Investigator turns in order; the blind check and the judge answer whenever they are asked. */
  const unrelated = { relation: "unrelated", reason: "The quoted words are another applicant's request." };
  const dated = { verdict: "out_of_date", words: "one step from final approval", reason: "The summary gives an earlier stage as where things stand." };
  async function scripted(turns: unknown[], judge: unknown, tools: InvestigationOptions["tools"], input: ReadPage, options: InvestigationOptions = {}, onTurn = (_n: number) => {}, subject: unknown = unrelated, words: unknown = dated) {
    const requests: ProviderRequest[] = [];
    let n = 0;
    const local = async (req: ProviderRequest) => {
      requests.push(req);
      const name = req.jsonSchema?.name;
      const reply = name === "matter_citation" ? states : name === "matter_judge" ? judge : name === "matter_subject" ? subject : name === "matter_page_words" ? words : turns.shift();
      if (name === "matter_investigate") onTurn(++n);
      if (!reply) throw new Error("No more responses");
      return { text: JSON.stringify(reply), inputTokens: 10, outputTokens: 5 };
    };
    const result = await runWithAiRequestContext({ staffStudio: { local } }, () => investigateMatter(db, 1, input, { tools, ...options }));
    return { result, requests, turns: requests.filter((r) => r.jsonSchema?.name === "matter_investigate") };
  }
  /** `proven`: for a quoted passage of minutes, the agenda item the records prove its decision is under (none unless
   * given). A quote from an agenda item's own record is that item's, as the real lookup finds for an item's own motion. */
  const library = (topic: unknown, texts: Record<string, string>, decisions: unknown[] = [], proven: Record<string, string> = {}, unsure = "") => ({
    call: vi.fn(async (name: string, args: Record<string, unknown>) => {
      if (name === "topic") return topic;
      if (name === "cited_item") {
        const item = String(args.ref).startsWith("item:") ? args.ref : (proven[String(args.ref)] ?? null);
        return item || !unsure ? { item } : { item, unsure };
      }
      if (name === "read") return { ref: args.ref, text: texts[String(args.ref)] ?? "" };
      if (name === "decisions") return { rows: decisions };
      return { rows: [] };
    }),
  });

  const rezoning: ReadPage = {
    title: "Rockland Road rezoning", heading: "Rockland Road rezoning (Bylaw No. 3011)", description: "",
    body: "Where it stands: one step from final approval.",
    entries: [{ key: "agenda-21", text: "Mar 1, 2022 · Council gave Bylaw No. 3011 third reading." }],
  };
  const third = "That Council give Bylaw No. 3011 third reading. | RESULT: CARRIED";
  const adopted = "That Council adopt Bylaw No. 3011. | RESULT: CARRIED";
  const rezoningTools = () => library(
    { topic: { title: "Rockland Road rezoning", identifier: "Bylaw 3011" }, rows: [{ meeting: "meeting:2", ref: "item:21" }] },
    {
      "item:21": "MOTION motion:21: " + third,
      // Filed under another item, beside the adoption of an unrelated bylaw.
      "item:3802": "MOTION motion:3802: " + adopted + "\nMOTION motion:3803: That Council adopt Bylaw No. 3027. | RESULT: CARRIED",
    },
    [{ ref: "item:3802", date: "2022-04-19", meeting: "meeting:9", kind: "adoption" }],
  );
  const s1 = { ...step, id: "s1", ref: "item:21", date: "2022-03-01", outcome: "reading", action: "Council gave Bylaw No. 3011 third reading.", conditions: "", quote: third };
  const s2 = { ...step, id: "s2", ref: "item:3802", date: "2022-04-19", outcome: "adopted", action: "Council adopted Bylaw No. 3011.", conditions: "", quote: adopted };
  const lead = { what: "Whether Bylaw No. 3027 covers the same land", why: "Adopted beside it", status: "open", tried: "" };
  const staleStatus = { findings: [{ key: "page", kind: "stale_status", detail: "The page says one step from final approval, but Council adopted Bylaw No. 3011 on April 19, 2022.", citations: ["s1", "s2"] }] };
  const rezoningTurns = (leads: unknown[]) => [
    { ...blank, status: "continue", calls: [call("history", { identifier: "Bylaw 3011" }), call("decisions", { identifier: "Bylaw 3011" }),
      call("meeting_outline", { meeting: "meeting:2" }), call("read", { ref: "item:21" })] },
    { ...blank, status: "continue", calls: [call("read", { ref: "item:3802" })] },
    { ...blank, steps: [s1, s2], leads },
    ...(leads.length ? [blank] : []),
    { ...blank, answers: [{ key: "page", verdict: "stated differently", steps: ["s1", "s2"], looked: "" }, { key: "agenda-21", verdict: "stated", steps: ["s1"], looked: "" }] },
    ...(leads.length ? [blank] : []),
  ];

  it("finds an adoption filed under another item on a page the reader had nothing to flag, and proposes a sourced edit", async () => {
    const tools = rezoningTools();
    const { result, turns } = await scripted(rezoningTurns([]), staleStatus, tools, rezoning);
    expect(result.unmet).toEqual([]);
    expect(result.status).toBe("complete");
    // It chose where to look: the decision was reached through the bylaw number, not through anything on the page.
    expect(tools.call).toHaveBeenCalledWith("decisions", { identifier: "Bylaw 3011" });
    expect(tools.call).toHaveBeenCalledWith("read", { ref: "item:3802" });
    expect(turns.slice(0, 3).some((r) => r.prompt.includes("one step from final approval"))).toBe(false);
    const flags = investigationToFlags(result, rezoning);
    const sources = [{ date: "2022-03-01", ref: "item:21", quote: third }, { date: "2022-04-19", ref: "item:3802", quote: adopted }];
    expect(flags).toEqual([expect.objectContaining({
      key: null, source: "investigation", finding: "stale_status", problem: "page_issue", verdict: null, excerpt: rezoning.body,
      reason: staleStatus.findings[0].detail,
      fix: "Update the current status, preserving the earlier step: 2022-04-19: Council adopted Bylaw No. 3011.",
      research: expect.objectContaining({ verified: false, ref: "item:3802", sources }),
    }), expect.objectContaining({
      // The adopting item is not on the timeline, so the step is proposed too, whatever the judge called the problem.
      key: null, source: "investigation", finding: "missing_outcome", problem: "page_issue", verdict: null,
      reason: "The timeline has no entry for this decision: 2022-04-19: Council adopted Bylaw No. 3011.",
      fix: "Link item:3802 and add this timeline step: 2022-04-19: Council adopted Bylaw No. 3011.",
      research: expect.objectContaining({ verified: false, ref: "item:3802", sources }),
    })]);
    // The bylaw adopted beside it is nobody's finding.
    expect(JSON.stringify(flags)).not.toContain("3027");
    const report = investigationReport(result, flags);
    expect(report).toMatchObject({ status: "complete", gaps: [], findings: [{ kind: "stale_status", key: null, flagged: true }, { kind: "missing_outcome", key: null, flagged: true }] });
    expect(report.searched).toEqual(expect.arrayContaining(["Every record naming “Bylaw 3011”", "Recorded decisions on “Bylaw 3011”"]));
    expect(report.timeline?.map((t) => [t.date, t.ref, t.outcome])).toEqual([["2022-03-01", "item:21", "reading"], ["2022-04-19", "item:3802", "adopted"]]);
    expect(report.counts).toMatchObject({ reads: 2, turns: 4 });
    // What it found stated, entry by entry, for the bar to show beside a flag of the check that says otherwise.
    expect(report.confirmed).toEqual([{ key: "agenda-21", sources: [{ date: "2022-03-01", ref: "item:21", quote: third }] }]);
  });

  it("keeps that finding when a lead is left open, and says in plain words what was not finished", async () => {
    const { result } = await scripted(rezoningTurns([lead]), staleStatus, rezoningTools(), rezoning);
    expect(result.status).toBe("incomplete");
    expect(result.unmet).toEqual(["Follow or close: " + lead.what]);
    const flags = investigationToFlags(result, rezoning);
    expect(flags.map((f) => f.finding)).toEqual(["stale_status", "missing_outcome"]);
    expect(flags[0]).toMatchObject({ finding: "stale_status", verdict: null, research: { verified: false } });
    const report = investigationReport(result, flags);
    expect(report.status).toBe("incomplete");
    expect(report.gaps).toEqual(["One lead was not followed to the end: " + lead.what]);
    expect(report.leads).toEqual([{ what: lead.what, status: "open" }]);
    // A finding for another version of the page is never handed over.
    expect(investigationToFlags(result, { ...rezoning, body: "Where it stands: adopted April 19, 2022." })).toEqual([]);
  });

  // As a real run went: both adoptions of April 19 verified, other leads still open, and the neighbouring bylaw's
  // adoption proposed for this page twice, once on a related topic's card and once on a linked mention.
  it("hands over this topic's own proven changes from an incomplete run, and never the bylaw adopted beside it", async () => {
    const lots: ReadPage = { ...rezoning, entries: [...rezoning.entries,
      { key: "mention-5078", text: "Apr 19, 2022 · Bylaws for adoption." },
      { key: "related-1076", text: "Related topic: Rockland Road small lots (Bylaw No. 3027)" }] };
    const beside = "That Council adopt Bylaw No. 3027. | RESULT: CARRIED";
    const tools = library(
      { topic: { title: "Rockland Road rezoning", identifier: "Bylaw 3011" }, rows: [{ meeting: "meeting:2", ref: "item:21", title: "Bylaw No. 3011: 410 Rockland Road (Third Reading)" }] },
      { "item:21": "MOTION motion:21: " + third, "item:3802": "MOTION motion:3802: " + adopted, "item:3803": "MOTION motion:3803: " + beside },
      [{ ref: "item:3802", date: "2022-04-19", meeting: "meeting:9", kind: "adoption" }, { ref: "item:3803", date: "2022-04-19", meeting: "meeting:9", kind: "adoption" }],
    );
    const s3 = { ...s2, id: "s3", ref: "item:3803", action: "Council adopted Bylaw No. 3027.", quote: beside };
    const turns = () => [
      { ...blank, status: "continue", calls: [call("history", { identifier: "Bylaw 3011" }), call("decisions", { identifier: "Bylaw 3011" }),
        call("meeting_outline", { meeting: "meeting:2" }), call("read", { ref: "item:21" })] },
      { ...blank, status: "continue", calls: [call("read", { ref: "item:3802" }), call("read", { ref: "item:3803" })] },
      { ...blank, steps: [s1, s2, s3], leads: [lead] },
      blank,
      { ...blank, answers: [{ key: "page", verdict: "stated differently", steps: ["s1", "s2"], looked: "" }, { key: "agenda-21", verdict: "stated", steps: ["s1"], looked: "" },
        { key: "mention-5078", verdict: "stated", steps: ["s3"], looked: "" }, { key: "related-1076", verdict: "stated", steps: ["s3"], looked: "" }] },
      blank,
    ];
    const timelineStep = { key: "page", kind: "missing_outcome", detail: "The timeline has no entry for the adoption of Bylaw No. 3011 on April 19, 2022.", citations: ["s1", "s2"] };
    const neighbour = (key: string) => ({ key, kind: "missing_outcome", detail: "Council adopted Bylaw No. 3027 on April 19, 2022.", citations: ["s3"] });
    const judge = { findings: [staleStatus.findings[0], timelineStep, neighbour("related-1076"), neighbour("mention-5078")] };
    const { result } = await scripted(turns(), judge, tools, lots);
    expect(result.status).toBe("incomplete");
    // The mention was "answered" with the neighbouring bylaw's adoption, which is item 3803's record and not its own.
    expect(result.unmet).toEqual(["Follow or close: " + lead.what, "Answer mention-5078: cites no record of this entry's own: read item:5078 and cite what it says"]);
    expect(result.ownInstruments).toEqual(["Bylaw 3011"]);
    // Both proposals for this page survive the open lead, each resting on the adoption in item 3802.
    const flags = investigationToFlags(result, lots);
    expect(flags.map((f) => [f.key, f.finding, f.research?.ref])).toEqual([[null, "stale_status", "item:3802"], [null, "missing_outcome", "item:3802"]]);
    expect(flags[1].fix).toBe("Link item:3802 and add this timeline step: 2022-04-19: Council adopted Bylaw No. 3011.");
    // The neighbour's adoption is true and is shown once, with its record, but it is not this page's to apply.
    expect(JSON.stringify(flags)).not.toContain("3027");
    const report = investigationReport(result, flags);
    expect(report.findings!.map((f) => [f.kind, f.key, f.flagged, f.elsewhere ?? null, f.suggestion === ""])).toEqual([
      ["stale_status", null, true, null, false], ["missing_outcome", null, true, null, false],
      ["missing_outcome", "related-1076", false, "This is about a related topic, which has its own page.", true],
    ]);
    expect(report.findings![2].sources).toEqual([{ date: "2022-04-19", ref: "item:3803", quote: beside }]);
    expect(report.timeline!.map((t) => t.ref)).toEqual(["item:21", "item:3802", "item:3803"]);
    // Hung on the mention alone, it is still another bylaw's decision: the rules read which bylaw the record is on.
    const again = await scripted(turns(), { findings: [neighbour("mention-5078")] }, tools, lots);
    expect(investigationToFlags(again.result, lots)).toEqual([]);
    expect(investigationReport(again.result, []).findings).toEqual([expect.objectContaining({
      key: null, flagged: false, elsewhere: "This decision is on Bylaw 3027, which nothing filed under this topic names." }),
      // This topic's own adoption, which the judge left out this time: proved, under an item that is not on the
      // timeline. It is reported with its record, and the program proposes nothing the judge did not find.
      expect.objectContaining({ kind: "missing_outcome", key: null, flagged: false, suggestion: "",
        detail: "The records show this step of the topic's own: 2022-04-19: Council adopted Bylaw No. 3011.",
        observed: "It is recorded under item:3802, which is not on this topic's timeline. Nothing is proposed for it: add it as an issue of your own if it belongs here.",
        sources: [{ date: "2022-04-19", ref: "item:3802", quote: adopted }] })]);
  });

  // As a real run went: the status finding was right, and the same adoption was also hung on the earlier reading's
  // entry as a "superseded detail", which would have had Fix reword an entry that is correct for its date.
  it("never proposes a later decision as an edit to the earlier entry: the status is updated and the missing step added", async () => {
    const onEntry = { key: "agenda-21", kind: "superseded_detail", detail: "Third reading was later followed by adoption on April 19, 2022.", citations: ["s1", "s2"] };
    const { result } = await scripted(rezoningTurns([]), { findings: [staleStatus.findings[0], onEntry] }, rezoningTools(), rezoning);
    expect(result.status).toBe("complete");
    expect(result.findings.map((f) => [f.key, f.kind, f.from ?? null])).toEqual([["page", "stale_status", null], ["page", "missing_outcome", "agenda-21"]]);
    const flags = investigationToFlags(result, rezoning);
    expect(flags.map((f) => [f.key, f.finding, f.fix])).toEqual([
      [null, "stale_status", "Update the current status, preserving the earlier step: 2022-04-19: Council adopted Bylaw No. 3011."],
      [null, "missing_outcome", "Link item:3802 and add this timeline step: 2022-04-19: Council adopted Bylaw No. 3011."],
    ]);
    // Nothing targets the dated entry, and it is reported as confirmed by its own record.
    expect(flags.some((f) => f.key === "agenda-21" || f.excerpt === rezoning.entries[0].text)).toBe(false);
    expect(investigationReport(result, flags).confirmed).toEqual([{ key: "agenda-21", sources: [{ date: "2022-03-01", ref: "item:21", quote: third }] }]);
    // Hung on the entry alone, it is still the page's.
    const alone = await scripted(rezoningTurns([]), { findings: [onEntry] }, rezoningTools(), rezoning);
    expect(investigationToFlags(alone.result, rezoning).map((f) => [f.key, f.finding, f.reason])).toEqual([[null, "missing_outcome", onEntry.detail]]);
  });

  // As real minutes are: one "Bylaws" section filed under no agenda item, holding this bylaw's adoption and the
  // neighbour's, each vote under its own item in the motions. The filing says nothing about which item it is.
  it("adds a step quoted from unfiled minutes only under the agenda item the records prove, and leaves it to a person otherwise", async () => {
    const minutes = "10.3 Bylaw No. 3011\nThat Council adopt Bylaw No. 3011.\nCARRIED\n10.4 Bylaw No. 3027\nTHAT Council adopt Bylaw No. 3027.\nCARRIED";
    const townhouses: ReadPage = { title: "Rockland Road townhouses", heading: "Rockland Road townhouses (Bylaw No. 3027)", description: "",
      body: "Where it stands: one step from final approval.", entries: [{ key: "agenda-31", text: "Mar 1, 2022 · Council gave Bylaw No. 3027 third reading." }] };
    const reading = "That Council give Bylaw No. 3027 third reading. | RESULT: CARRIED";
    const vote = "THAT Council adopt Bylaw No. 3027.\nCARRIED";
    const tools = (proven: Record<string, string>) => library(
      { topic: { title: "Rockland Road townhouses", identifier: "Bylaw 3027" }, rows: [{ meeting: "meeting:2", ref: "item:31" }] },
      { "item:31": "MOTION motion:31: " + reading, "section:18499": minutes },
      [{ ref: "section:18499", date: "2022-04-19", meeting: "meeting:9", kind: "adoption" }], proven);
    const t1 = { ...step, id: "t1", ref: "item:31", date: "2022-03-01", outcome: "reading", action: "Council gave Bylaw No. 3027 third reading.", conditions: "", quote: reading };
    const t2 = { ...step, id: "t2", ref: "section:18499", date: "2022-04-19", outcome: "adopted", action: "Council adopted Bylaw No. 3027.", conditions: "", quote: vote };
    const turns = () => [
      { ...blank, status: "continue", calls: [call("history", { identifier: "Bylaw 3027" }), call("decisions", { identifier: "Bylaw 3027" }),
        call("meeting_outline", { meeting: "meeting:2" }), call("read", { ref: "item:31" })] },
      { ...blank, status: "continue", calls: [call("read", { ref: "section:18499" })] },
      { ...blank, steps: [t1, t2] },
      { ...blank, answers: [{ key: "page", verdict: "stated differently", steps: ["t1", "t2"], looked: "" }, { key: "agenda-31", verdict: "stated", steps: ["t1"], looked: "" }] },
    ];
    const stale = { key: "page", kind: "stale_status", detail: "The page says one step from final approval, but Council adopted Bylaw No. 3027 on April 19, 2022.", citations: ["t1", "t2"] };
    const missing = { ...stale, kind: "missing_outcome", detail: "The timeline does not show the adoption of Bylaw No. 3027." };
    const proposed = async (proven: Record<string, string>, findings: unknown[], gaps: string[] = []) => {
      const library = tools(proven);
      const { result } = await scripted(turns(), { findings }, library, townhouses);
      expect(investigationGaps(result.unmet)).toEqual(gaps);
      expect(result.status).toBe(gaps.length ? "incomplete" : "complete");
      // It asks about the words it verified, never about the section as a whole.
      expect(library.call).toHaveBeenCalledWith("cited_item", { ref: "section:18499", quote: vote });
      return investigationToFlags(result, townhouses).map((f) => [f.finding, f.research?.ref, f.fix]);
    };
    const status = ["stale_status", "section:18499", "Update the current status, preserving the earlier step: 2022-04-19: Council adopted Bylaw No. 3027."];
    // Proven to be the second vote's own item, which is not on the timeline: the step is proposed under that item.
    expect(await proposed({ "section:18499": "item:3803" }, [stale])).toEqual([status,
      ["missing_outcome", "section:18499", "Link item:3803 and add this timeline step: 2022-04-19: Council adopted Bylaw No. 3027."]]);
    // Proven to be an item the page already shows: the status is out of date, and no step is missing.
    expect(await proposed({ "section:18499": "item:31" }, [stale])).toEqual([status]);
    // No one item proven: nothing says the timeline lacks it, so no step is made up from the status finding, and the
    // run says what it could not check instead of calling itself finished,
    const unplaced = ["It could not tell which agenda item records the decision of 2022-04-19 (section:18499), so it did not check whether the timeline shows it."];
    expect(await proposed({}, [stale], unplaced)).toEqual([status]);
    // and the judge's own missing decision names no item to link: which one is left for a person.
    expect(await proposed({}, [stale, missing], unplaced)).toEqual([status,
      ["missing_outcome", "section:18499", "Add this timeline step, recorded in section:18499: 2022-04-19: Council adopted Bylaw No. 3027."]]);
  });

  // As a real run went: a road closure bylaw given three readings and adopted four weeks later in minutes nobody filed,
  // then amended two years on by a second bylaw. The page still said one step from final approval. The judge cited
  // the whole story in order, ending on the amending bylaw's adoption, and the finding was dropped as that bylaw's.
  describe("a chain that runs on past this topic's own decision to another bylaw", () => {
    const closure: ReadPage = { title: "Harbour Lane road closure", heading: "Harbour Lane road closure (Bylaw No. 4916)", description: "",
      body: "Where it stands: the road closure is one step from final approval.",
      entries: [{ key: "agenda-41", text: "Jun 1, 2020 · Council gave Bylaw No. 4916 first, second and third reading. One step from final approval." }] };
    const readings = "That Council give Bylaw No. 4916 first, second and third readings. | RESULT: CARRIED";
    const adoption = "That Council adopt Bylaw 4916.\nCARRIED.";
    const report = "This report is for Council to consider Bylaw 5095, which will amend Bylaw 4916 by changing the road closure plan.";
    const amended = "THAT Council adopt Bylaw No. 5095.\nMotion CARRIED.";
    // Each adoption is proved to be under its own agenda item, and neither item is on the page.
    const tools = (proven: Record<string, string> = { "section:11654": "item:6001", "section:16905": "item:6003" }, unsure = "") => library(
      { topic: { title: "Harbour Lane road closure", identifier: "Bylaw 4916" }, rows: [{ meeting: "meeting:4", ref: "item:41", title: "Bylaw No. 4916 (First, Second and Third Reading)" }] },
      { "item:41": "MOTION motion:41: " + readings, "section:11654": "9. BYLAWS\n" + adoption, "section:20574": report, "section:16905": "10. BYLAWS\n" + amended },
      [{ ref: "section:11654", date: "2020-06-29", meeting: "meeting:5", kind: "adoption" }, { ref: "section:20574", date: "2022-06-06", meeting: "meeting:7", kind: "report" },
        { ref: "section:16905", date: "2022-06-20", meeting: "meeting:8", kind: "adoption" }], proven, unsure);
    const c1 = { ...step, id: "c1", ref: "item:41", date: "2020-06-01", outcome: "reading", action: "Council gave Bylaw No. 4916 first, second and third reading.", conditions: "", quote: readings };
    const c2 = { ...step, id: "c2", ref: "section:11654", date: "2020-06-29", outcome: "adopted", action: "Council adopted Bylaw No. 4916.", conditions: "", quote: adoption };
    const c3 = { ...step, id: "c3", ref: "section:20574", date: "2022-06-06", outcome: "proposed", action: "Staff reported on Bylaw No. 5095, which would amend Bylaw No. 4916.", conditions: "", quote: report };
    const c4 = { ...step, id: "c4", ref: "section:16905", date: "2022-06-20", outcome: "adopted", action: "Council adopted Bylaw No. 5095.", conditions: "", quote: amended };
    const turns = (steps: unknown[] = [c1, c2, c3, c4], page = ["c1", "c2", "c4"], more: unknown[] = []) => [
      { ...blank, status: "continue", calls: [call("history", { identifier: "Bylaw 4916" }), call("decisions", { identifier: "Bylaw 4916" }),
        call("meeting_outline", { meeting: "meeting:4" }), call("read", { ref: "item:41" })] },
      { ...blank, status: "continue", calls: [call("read", { ref: "section:11654" }), call("read", { ref: "section:20574" }), call("read", { ref: "section:16905" })] },
      { ...blank, steps },
      { ...blank, answers: [{ key: "page", verdict: "stated differently", steps: page, looked: "" }, { key: "agenda-41", verdict: "stated", steps: ["c1"], looked: "" }, ...more] },
    ];
    const whole = { key: "page", kind: "stale_status", citations: ["c1", "c2", "c3", "c4"],
      detail: "The page says one step from final approval, but Bylaw No. 4916 was adopted on June 29, 2020 and the amending Bylaw No. 5095 on June 20, 2022." };
    const asked = (requests: ProviderRequest[]) => requests.filter((r) => r.jsonSchema?.name === "matter_page_words").map((r) => JSON.parse(r.prompt).decision.action);
    const ownStatus = "Update the current status, preserving the earlier step: 2020-06-29: Council adopted Bylaw No. 4916.";
    const ownStep = "Link item:6001 and add this timeline step: 2020-06-29: Council adopted Bylaw No. 4916.";

    it("proposes the topic's own adoption, on its own records, and leaves the amending bylaw out of the edit", async () => {
      const { result, requests } = await scripted(turns(), { findings: [whole] }, tools(), closure);
      expect(result.unmet).toEqual([]);
      expect(result.ownInstruments).toEqual(["Bylaw 4916"]);
      const flags = investigationToFlags(result, closure);
      const sources = [{ date: "2020-06-01", ref: "item:41", quote: readings }, { date: "2020-06-29", ref: "section:11654", quote: adoption }];
      expect(flags.map((f) => [f.key, f.finding, f.fix, f.research?.ref, f.research?.sources])).toEqual([
        [null, "stale_status", ownStatus, "section:11654", sources],
        [null, "missing_outcome", ownStep, "section:11654", sources],
      ]);
      // Nothing a person can approve, and nothing Fix is given, names the other bylaw as something to change.
      expect(flags.map((f) => f.reason)).toEqual(["The page's status is behind this topic's own record: 2020-06-29: Council adopted Bylaw No. 4916.",
        "The timeline has no entry for this decision: 2020-06-29: Council adopted Bylaw No. 4916."]);
      expect(JSON.stringify(flags)).not.toContain("5095");
      expect(flags.every((f) => f.verdict === null && f.research?.verified === false)).toBe(true);
      // Whether the page is out of date was asked of this topic's decision, never of the amending bylaw's.
      expect(asked(requests)).toEqual(["Council adopted Bylaw No. 4916."]);
      // The judge's own finding is still reported, once and with its records, as another bylaw's.
      expect(investigationReport(result, flags).findings!.map((f) => [f.kind, f.flagged, f.elsewhere ?? null, f.sources.map((x) => x.ref)])).toEqual([
        ["stale_status", false, "This decision is on Bylaw 5095, which nothing filed under this topic names.", ["item:41", "section:11654", "section:20574", "section:16905"]],
        ["stale_status", true, null, ["item:41", "section:11654"]],
        ["missing_outcome", true, null, ["item:41", "section:11654"]],
      ]);
    });

    it("does the same when the page's answer rests on the later bylaw alone, and once only when the judge also found it", async () => {
      const again = await scripted(turns(undefined, ["c4"]), { findings: [whole] }, tools(), closure);
      expect(investigationToFlags(again.result, closure).map((f) => [f.finding, f.fix])).toEqual([["stale_status", ownStatus], ["missing_outcome", ownStep]]);
      const direct = { ...whole, citations: ["c1", "c2"], detail: "The page says one step from final approval, but Council adopted Bylaw No. 4916 on June 29, 2020." };
      const both = await scripted(turns(), { findings: [whole, direct] }, tools(), closure);
      expect(investigationToFlags(both.result, closure).map((f) => [f.finding, f.reason === direct.detail || f.fix])).toEqual([["stale_status", true], ["missing_outcome", ownStep]]);
    });

    it("leaves a dated earlier stage alone: with no words above the timeline out of date, only the missing step is proposed", async () => {
      const history: ReadPage = { ...closure, body: "Council gave the bylaw three readings on June 1, 2020." };
      const consistent = { verdict: "consistent", words: "", reason: "The summary dates the readings and gives no current stage." };
      const { result } = await scripted(turns(), { findings: [whole] }, tools(), history, {}, undefined, undefined, consistent);
      expect(result.unmet).toEqual([]);
      expect(investigationToFlags(result, history).map((f) => [f.finding, f.fix])).toEqual([["missing_outcome", ownStep]]);
      // Already on the timeline as well: nothing is proposed, and no note is made of a finding the judge never made.
      const shown: ReadPage = { ...history, entries: [...history.entries, { key: "agenda-6001", text: "Jun 29, 2020 · Council adopted Bylaw No. 4916." }] };
      const none = await scripted(turns(undefined, undefined, [{ key: "agenda-6001", verdict: "stated", steps: ["c2"], looked: "" }]), { findings: [whole] }, tools(), shown, {}, undefined, undefined, consistent);
      expect(none.result.unmet).toEqual([]);
      expect(investigationToFlags(none.result, shown)).toEqual([]);
      expect(none.result.findings.map((f) => f.citations)).toEqual([["c1", "c2", "c3", "c4"]]);
    });

    it("never takes the other bylaw's decision for this topic's: an earlier reading already shown proposes nothing", async () => {
      const crossed = { ...whole, citations: ["c1", "c4"], detail: "The page says one step from final approval, but Bylaw No. 5095 was adopted on June 20, 2022." };
      const consistent = { verdict: "consistent", words: "", reason: "The page gives this stage." };
      const { result, requests } = await scripted(turns([c1, c4], ["c1", "c4"]), { findings: [crossed] }, tools(), closure, {}, undefined, undefined, consistent);
      expect(investigationToFlags(result, closure)).toEqual([]);
      expect(asked(requests)).toEqual(["Council gave Bylaw No. 4916 first, second and third reading."]);
      expect(investigationReport(result, []).findings).toEqual([expect.objectContaining({ kind: "stale_status", flagged: false, elsewhere: expect.stringContaining("Bylaw 5095") })]);
    });

    // As the real meeting is: its agenda items stop before the bylaws, and no item or motion row holds the adoption.
    // The signed minutes, filed under no item, are the only record of it.
    it("keeps the status finding when no agenda item at all records the adoption, and adds no entry for it", async () => {
      const NO_ROW = "the cited minutes passage is filed under no agenda item, no motion row holds the quoted words and the minutes around them name no one agenda item, so which item to add is left for a person";
      const library = tools({}, NO_ROW);
      const { result } = await scripted(turns(), { findings: [whole] }, library, closure);
      const flags = investigationToFlags(result, closure);
      // The status is still actionable, from the minutes themselves.
      expect(flags.map((f) => [f.finding, f.fix, f.research?.ref])).toEqual([["stale_status", ownStatus, "section:11654"]]);
      // No timeline entry is proposed: none is borrowed from another item of that meeting and none is made up.
      expect(flags.some((f) => f.finding === "missing_outcome")).toBe(false);
      expect(JSON.stringify(flags)).not.toMatch(/item:\d+ and add|5095/);
      // The adoption is reported as what the records show, with its source and why Fix has nothing to add.
      const report = investigationReport(result, flags);
      expect(report.findings!.filter((f) => f.observed)).toEqual([{ kind: "missing_outcome", key: null, flagged: false, suggestion: "",
        detail: "The records show this step of the topic's own: 2020-06-29: Council adopted Bylaw No. 4916.",
        observed: `Fix has no timeline entry to add for this: ${NO_ROW}. None of this topic's own entries is from that meeting.`,
        sources: [{ date: "2020-06-29", ref: "section:11654", quote: adoption }] }]);
      // The amending bylaw's adoption is not this topic's step, so it is not observed here either.
      expect(report.findings!.filter((f) => f.observed).some((f) => JSON.stringify(f).includes("5095"))).toBe(false);
      expect(investigationGaps(result.unmet)).toEqual(["It could not tell which agenda item records the decision of 2020-06-29 (section:11654), so it did not check whether the timeline shows it."]);
    });

    it("cuts the chain only at a step the record rules proved on the topic's own bylaw", async () => {
      // The adoption quoted without its printed result: a model may accept it, but the rules did not prove it.
      const unruled = { ...c2, quote: "That Council adopt Bylaw 4916." };
      const { result } = await scripted(turns([c1, unruled, c3, c4]), { findings: [{ ...whole, citations: ["c2", "c3", "c4"] }] }, tools(), closure);
      expect(investigationToFlags(result, closure)).toEqual([]);
      expect(result.findings.map((f) => f.via ?? null)).toEqual([null]);
    });
  });

  // As a real run went: a permit considered, issued and later renewed. The page shows the consideration and the
  // renewal. The issuance is only in minutes filed under no agenda item, from a meeting whose agenda items stop short
  // of it. The investigator recorded and verified it, the judge reported nothing, and nothing was surfaced.
  it("reports a proven step of the topic's own that no agenda item records, as an observation and never as an edit", async () => {
    const permit: ReadPage = { title: "Temporary use permit at 12 Orchard Road", heading: "Temporary use permit at 12 Orchard Road (TUP16-0002)", description: "",
      body: "Council renewed the permit in 2019.",
      entries: [{ key: "agenda-71", text: "Aug 15, 2016 · Council directed staff to give notice of Temporary Use Permit TUP16-0002." },
        { key: "agenda-72", text: "Aug 19, 2019 · Council renewed Temporary Use Permit TUP16-0002." }] };
    const notice = "That Council direct staff to give notice that Council will consider issuing Temporary Use Permit No. TUP16-0002. | RESULT: CARRIED";
    const issued = "That Council issue Temporary Use Permit No. TUP16-0002 for 12 Orchard Road for a period of three years.\nCARRIED.";
    const renewed = "That Council renew Temporary Use Permit No. TUP16-0002. | RESULT: CARRIED";
    const tools = library(
      { topic: { title: "Temporary use permit at 12 Orchard Road", identifier: "TUP16-0002" }, rows: [{ meeting: "meeting:85", ref: "item:71" }, { meeting: "meeting:120", ref: "item:72" }] },
      { "item:71": "MOTION motion:71: " + notice, "item:72": "MOTION motion:72: " + renewed, "section:6306": "6. PERMITS\na) TUP16-0002 – 12 Orchard Road\n" + issued },
      [{ ref: "section:6306", date: "2016-09-06", meeting: "meeting:86", kind: "issued" }], {},
      "the cited minutes passage is filed under no agenda item, no motion row holds the quoted words and the minutes around them name no one agenda item, so which item to add is left for a person");
    const o1 = { ...step, id: "o1", ref: "item:71", date: "2016-08-15", outcome: "directed", action: "Council directed staff to give notice of Temporary Use Permit TUP16-0002.", conditions: "", quote: notice };
    const o2 = { ...step, id: "o2", ref: "section:6306", date: "2016-09-06", outcome: "approved", action: "Council issued Temporary Use Permit TUP16-0002 for three years.", conditions: "", quote: issued };
    const o3 = { ...step, id: "o3", ref: "item:72", date: "2019-08-19", outcome: "approved", action: "Council renewed Temporary Use Permit TUP16-0002.", conditions: "", quote: renewed };
    const turns = [
      { ...blank, status: "continue", calls: [call("history", { identifier: "TUP16-0002" }), call("decisions", { identifier: "TUP16-0002" }),
        call("meeting_outline", { meeting: "meeting:85" }), call("meeting_outline", { meeting: "meeting:120" }), call("read", { ref: "item:71" }), call("read", { ref: "item:72" })] },
      { ...blank, status: "continue", calls: [call("read", { ref: "section:6306" })] },
      { ...blank, steps: [o1, o2, o3] },
      { ...blank, answers: [{ key: "page", verdict: "stated", steps: ["o3"], looked: "" }, { key: "agenda-71", verdict: "stated", steps: ["o1"], looked: "" },
        { key: "agenda-72", verdict: "stated", steps: ["o3"], looked: "" }] },
    ];
    const { result } = await scripted(turns, { findings: [] }, tools, permit);
    expect(result.unmet).toEqual([]);
    expect(result.ownInstruments).toEqual(["TUP 16-0002"]);
    // Nothing to rate and nothing for Fix: an entry needs an agenda item, and the records give none.
    expect(investigationToFlags(result, permit)).toEqual([]);
    const report = investigationReport(result, []);
    expect(report.findings).toEqual([{ kind: "missing_outcome", key: null, flagged: false, suggestion: "",
      detail: "The records show this step of the topic's own: 2016-09-06: Council issued Temporary Use Permit TUP16-0002 for three years.",
      observed: "Fix has no timeline entry to add for this: the cited minutes passage is filed under no agenda item, no motion row holds the quoted words and the minutes around them name no one agenda item, "
        + "so which item to add is left for a person. None of this topic's own entries is from that meeting.",
      sources: [{ date: "2016-09-06", ref: "section:6306", quote: issued }] }]);
    // The renewal and the notice are on the timeline, under their own items: neither is observed.
    expect(tools.call).toHaveBeenCalledWith("cited_item", { ref: "section:6306", quote: issued });
  });

  it("asks only for the latest value to be shown when the later record is already on the timeline", async () => {
    const both: ReadPage = { ...rezoning, entries: [...rezoning.entries, { key: "agenda-3802", text: "Apr 19, 2022 · Bylaws for adoption." }] };
    const tools = library(
      { topic: { title: "Rockland Road rezoning", identifier: "Bylaw 3011" }, rows: [{ meeting: "meeting:2", ref: "item:21" }, { meeting: "meeting:2", ref: "item:3802" }] },
      { "item:21": "MOTION motion:21: " + third, "item:3802": "MOTION motion:3802: " + adopted },
    );
    const turns = [
      { ...blank, status: "continue", calls: [call("history", { identifier: "Bylaw 3011" }), call("meeting_outline", { meeting: "meeting:2" }), call("read", { ref: "item:21" }), call("read", { ref: "item:3802" })] },
      { ...blank, steps: [s1, s2] },
      { ...blank, answers: [{ key: "page", verdict: "stated differently", steps: ["s1", "s2"], looked: "" }, { key: "agenda-21", verdict: "stated", steps: ["s1"], looked: "" },
        { key: "agenda-3802", verdict: "stated", steps: ["s2"], looked: "" }] },
    ];
    const judge = { findings: [staleStatus.findings[0], { key: "agenda-21", kind: "superseded_detail", detail: "Adoption followed third reading.", citations: ["s1", "s2"] }] };
    const { result } = await scripted(turns, judge, tools, both);
    expect(investigationToFlags(result, both).map((f) => [f.key, f.finding, f.fix])).toEqual([
      [null, "stale_status", "Update the current status, preserving the earlier step: 2022-04-19: Council adopted Bylaw No. 3011."],
      [null, "superseded_detail", "Keep the dated history and show the latest value: 2022-04-19: Council adopted Bylaw No. 3011."],
    ]);
  });

  // As a real run went: two carried votes on one permit, a month apart, both entries on the page, and a summary that
  // gives no date. The later vote has no motion row; the minutes print it under the item's heading. The judge reported
  // the page as presenting the earlier date as the issuance, and proposed showing the later one.
  describe("a later vote that the timeline already shows", () => {
    const first = "That Council issue Temporary Use Permit No. TUP11-0005 for a skateboarding school at 109-937 Dunford Avenue. | RESULT: CARRIED";
    const second = "That Council issue Temporary Use Permit No. TUP11-0005 for a skateboarding school at 109-937 Dunford Avenue for a period of twelve months.\nCARRIED.";
    const minutes = "8. PLANNING AND ZONING\na) TUP11-0005 – 109-937 Dunford Avenue\nMOVED BY: COUNCILLOR ALDER\nSECONDED: COUNCILLOR BIRCH\n" + second;
    const school = (summary: string): ReadPage => ({
      title: "Temporary use permit for a skateboarding school", heading: "Temporary use permit for a skateboarding school", description: "", body: summary,
      entries: [{ key: "agenda-12118", text: "Dec 19, 2011 · Council voted to issue Temporary Use Permit TUP11-0005." },
        { key: "agenda-10430", text: "Jan 16, 2012 · Council issued Temporary Use Permit TUP11-0005 for twelve months." }],
    });
    const undated = "A twelve-month temporary use permit for a skateboarding school at 109-937 Dunford Avenue. Where it stands: the permit was issued.";
    const tools = (proven: Record<string, string> = { "section:40451": "item:10430" }) => library(
      { topic: { title: "Temporary use permit for a skateboarding school", identifier: "TUP11-0005" }, rows: [{ meeting: "meeting:3", ref: "item:12118" }, { meeting: "meeting:4", ref: "item:10430" }] },
      { "item:12118": "MOTION motion:6961: " + first, "item:10430": "Agenda item 10430: TUP11-0005 – 109-937 Dunford Avenue", "section:40451": minutes },
      [{ ref: "motion:6961", item: "item:12118", date: "2011-12-19", meeting: "meeting:3", kind: "issued" }, { ref: "section:40451", date: "2012-01-16", meeting: "meeting:4", kind: "issued" }], proven);
    const d1 = { ...step, id: "d1", ref: "item:12118", date: "2011-12-19", outcome: "approved", action: "Council carried a motion to issue Temporary Use Permit TUP11-0005.", conditions: "", quote: first };
    const d2 = { ...step, id: "d2", ref: "section:40451", date: "2012-01-16", outcome: "approved", action: "Council issued Temporary Use Permit TUP11-0005 for twelve months.", conditions: "", quote: second };
    const turns = () => [
      { ...blank, status: "continue", calls: [call("history", { identifier: "TUP11-0005" }), call("decisions", { identifier: "TUP11-0005" }),
        call("meeting_outline", { meeting: "meeting:3" }), call("meeting_outline", { meeting: "meeting:4" }), call("read", { ref: "item:12118" })] },
      { ...blank, status: "continue", calls: [call("read", { ref: "section:40451" })] },
      { ...blank, steps: [d1, d2] },
      { ...blank, answers: [{ key: "page", verdict: "stated differently", steps: ["d1", "d2"], looked: "" }, { key: "agenda-12118", verdict: "stated", steps: ["d1"], looked: "" },
        { key: "agenda-10430", verdict: "stated", steps: ["d2"], looked: "" }] },
    ];
    // The judge's words in the real run.
    const claimed = { key: "page", kind: "superseded_detail", citations: ["d1", "d2"],
      detail: "Page presents the 12-month permit as issued on December 19, 2011. The dated chain shows December 19, 2011 was a motion to issue the Temporary Use Permit, with issuance recorded on January 16, 2012." };
    const consistent = { verdict: "consistent", words: "", reason: "The summary gives no date for the permit." };
    const note = "The timeline already shows this decision (Jan 16, 2012 · Council issued Temporary Use Permit TUP11-0005 for twelve months.), and the summary and status above it say nothing that it changes.";

    it("is reported as already on the page, with nothing sent to Fix, when the summary says nothing it changes", async () => {
      const page = school(undated);
      const library = tools();
      const { result, requests } = await scripted(turns(), { findings: [claimed] }, library, page, {}, undefined, undefined, consistent);
      expect(result.unmet).toEqual([]);
      expect(result.status).toBe("complete");
      // The item is asked of the words it verified, and the judge is told which entry shows each record.
      expect(library.call).toHaveBeenCalledWith("cited_item", { ref: "section:40451", quote: second });
      const judged = JSON.parse(requests.find((r) => r.jsonSchema?.name === "matter_judge")!.prompt);
      expect(judged.steps.map((s: any) => [s.id, s.entry])).toEqual([["d1", "agenda-12118"], ["d2", "agenda-10430"]]);
      // The check of the page's words sees the text above the timeline, that entry and the decision: not the judge's claim.
      const asked = requests.filter((r) => r.jsonSchema?.name === "matter_page_words");
      expect(asked).toHaveLength(1);
      expect(JSON.parse(asked[0].prompt)).toEqual({ page: { heading: page.heading, description: "", badge: null, summary: undated },
        entry: page.entries[1].text, decision: { date: "2012-01-16", action: d2.action, quote: second } });
      expect(asked[0].prompt).not.toContain("presents");
      expect(investigationToFlags(result, page)).toEqual([]);
      const report = investigationReport(result, []);
      expect(report).toMatchObject({ status: "complete", gaps: [], findings: [{ kind: "superseded_detail", key: null, flagged: false, shown: note, suggestion: "" }] });
      // Both entries stand as the records state them.
      expect(report.confirmed?.map((c) => c.key)).toEqual(["agenda-12118", "agenda-10430"]);
    });

    it("is not called missing, whatever the judge calls it, and no model is asked", async () => {
      const page = school(undated);
      const { result, requests } = await scripted(turns(), { findings: [{ ...claimed, kind: "missing_outcome", detail: "The issuance of January 16, 2012 is missing." }] }, tools(), page);
      expect(requests.filter((r) => r.jsonSchema?.name === "matter_page_words")).toEqual([]);
      expect(investigationToFlags(result, page)).toEqual([]);
      expect(result.findings).toEqual([expect.objectContaining({ kind: "missing_outcome",
        shown: "The timeline already shows this decision (Jan 16, 2012 · Council issued Temporary Use Permit TUP11-0005 for twelve months.)." })]);
      expect(result.status).toBe("complete");
    });

    it("is a finding only when words that are on the page say otherwise", async () => {
      // A summary that does give the earlier date: the words are copied, found on the page, and the finding stands.
      const wrong = school("Council issued a twelve-month permit on December 19, 2011.");
      const says = { verdict: "out_of_date", words: "issued a twelve-month permit on December 19, 2011", reason: "" };
      const stands = await scripted(turns(), { findings: [claimed] }, tools(), wrong, {}, undefined, undefined, says);
      expect(investigationToFlags(stands.result, wrong).map((f) => [f.key, f.finding, f.fix])).toEqual([
        [null, "superseded_detail", "Keep the dated history and show the latest value: 2012-01-16: Council issued Temporary Use Permit TUP11-0005 for twelve months."]]);
      expect(stands.result.verification).toContainEqual({ id: "page:d2", verdict: "states", reason: "The page says: issued a twelve-month permit on December 19, 2011" });
      // The same answer about a page that does not hold those words, or an answer that cannot tell: nothing is
      // proposed, and the run says it dropped a problem instead of calling itself finished.
      for (const reply of [says, { verdict: "unclear", words: "", reason: "" }]) {
        const page = school(undated);
        const { result } = await scripted(turns(), { findings: [claimed] }, tools(), page, {}, undefined, undefined, reply);
        expect(investigationToFlags(result, page)).toEqual([]);
        expect(result.findings).toEqual([]);
        expect(investigationGaps(result.unmet)).toEqual(["One possible problem was dropped because the evidence did not hold."]);
      }
    });

    it("asks the same of the page when the records do not say which item holds the vote", async () => {
      const page = school(undated);
      const { result, requests } = await scripted(turns(), { findings: [claimed] }, tools({}), page, {}, undefined, undefined, consistent);
      expect(JSON.parse(requests.find((r) => r.jsonSchema?.name === "matter_page_words")!.prompt).entry).toBeNull();
      expect(investigationToFlags(result, page)).toEqual([]);
      expect(investigationReport(result, []).findings).toEqual([expect.objectContaining({ shown: "The summary and status above the timeline say nothing that this decision changes." }),
        // The vote is reported with its source, and with the entry of the same meeting that may already show it.
        expect.objectContaining({ kind: "missing_outcome", flagged: false, observed: "Fix has no timeline entry to add for this: the records do not single out an agenda item for it. "
          + "The timeline has an entry from the same meeting (Jan 16, 2012 · Council issued Temporary Use Permit TUP11-0005 for twelve months.), which may already show it." })]);
      expect(investigationGaps(result.unmet)).toEqual(["It could not tell which agenda item records the decision of 2012-01-16 (section:40451), so it did not check whether the timeline shows it."]);
    });
  });

  it("decides whose decision a record is from the bylaws the topic's own records name, and stays out of it otherwise", () => {
    const adoption = { ...s2, action: "Council adopted Bylaw No. 3027.", quote: "That Council adopt Bylaw No. 3027. | RESULT: CARRIED" };
    const outcome = { kind: "missing_outcome" as const, key: "page" };
    expect(belongsElsewhere(outcome, [s1, adoption], ["Bylaw 3011"])).toContain("Bylaw 3027");
    // A companion bylaw filed under this topic, and one motion on both bylaws, are this topic's.
    expect(belongsElsewhere(outcome, [s1, adoption], ["Bylaw 3011", "Bylaw 3027"])).toBeNull();
    expect(belongsElsewhere(outcome, [{ ...adoption, action: "Council adopted Bylaw No. 3011 and Bylaw No. 3027." }], ["Bylaw 3011"])).toBeNull();
    // No bylaw or file on either side: nothing for the rules to read, so the other checks decide.
    expect(belongsElsewhere(outcome, [s1, adoption], [])).toBeNull();
    expect(belongsElsewhere(outcome, [{ ...adoption, action: "Council approved the grant.", quote: "That Council approve the grant. CARRIED." }], ["Bylaw 3011"])).toBeNull();
    // An entry that is about another bylaw is exactly what "different subject" reports.
    expect(belongsElsewhere({ kind: "different_subject", key: "agenda-12" }, [adoption], ["Bylaw 3011"])).toBeNull();
    expect(belongsElsewhere({ kind: "different_subject", key: "related-7" }, [adoption], [])).toContain("related topic");
  });

  const fair: ReadPage = {
    title: "Harvest Fair funding", heading: "Harvest Fair funding (2010)", description: "", body: "Council funded the 2010 Harvest Fair.",
    entries: [
      { key: "agenda-11", text: "Feb 1, 2010 · Council approved 5000 for the Harvest Fair." },
      { key: "agenda-12", text: "Feb 1, 2010 · Council approved a grant request." },
    ],
  };
  const fairQuote = "That Council approve 5000 for the Harvest Fair. CARRIED.";
  const choirQuote = "That Council approve the request of the Lakeside Choir Society for 800 toward its spring concert. CARRIED.";
  const fairTools = () => library(
    // One general grants file holds both requests.
    { topic: { title: "Harvest Fair funding", identifier: "1770-01" }, rows: [{ meeting: "meeting:2", ref: "item:11" }, { meeting: "meeting:2", ref: "item:12" }] },
    { "item:11": fairQuote, "item:12": choirQuote },
  );
  const f1 = { ...step, id: "s1", ref: "item:11", date: "2010-02-01", action: "Council approved 5000 for the Harvest Fair.", conditions: "", quote: fairQuote };
  const f2 = { ...step, id: "s2", ref: "item:12", date: "2010-02-01", action: "Council approved the Lakeside Choir Society's request for 800 toward its spring concert.", conditions: "", quote: choirQuote };
  const fairTurns = () => [
    { ...blank, status: "continue", calls: [call("history", { identifier: "1770-01" }), call("meeting_outline", { meeting: "meeting:2" }),
      call("read", { ref: "item:11" }), call("read", { ref: "item:12" })] },
    { ...blank, steps: [f1, f2] },
    { ...blank, answers: [{ key: "page", verdict: "stated", steps: ["s1"], looked: "" }, { key: "agenda-11", verdict: "stated", steps: ["s1"], looked: "" },
      { key: "agenda-12", verdict: "stated", steps: ["s2"], looked: "" }] },
  ];
  const otherSubject = (key: string, citations: string[]) => ({ findings: [{ key, kind: "different_subject", citations,
    detail: "This entry is the Lakeside Choir Society's own grant request, filed under the same grants file. It is not about the Harvest Fair." }] });

  it("flags an entry whose own record is another applicant's request on a shared file, citing that record", async () => {
    const { result } = await scripted(fairTurns(), otherSubject("agenda-12", ["s2"]), fairTools(), fair);
    expect(result.status).toBe("complete");
    const flags = investigationToFlags(result, fair);
    expect(flags).toEqual([expect.objectContaining({
      key: "agenda-12", source: "investigation", finding: "different_subject", problem: "different_story", verdict: null,
      excerpt: fair.entries[1].text, fix: expect.stringContaining("Take this entry off this page, or move it to its own topic."),
      research: expect.objectContaining({ verdict: "supported", verified: false, sources: [{ date: "2010-02-01", ref: "item:12", quote: choirQuote }] }),
    })]);
  });

  it("shows the blind check the subject and the entry's quoted words only, and stores its answer with the run", async () => {
    const { result, requests } = await scripted(fairTurns(), otherSubject("agenda-12", ["s2"]), fairTools(), fair);
    const asked = requests.filter((r) => r.jsonSchema?.name === "matter_subject");
    expect(asked).toHaveLength(1);
    expect(JSON.parse(asked[0].prompt)).toEqual({
      subject: { heading: fair.heading, title: fair.title, description: "", identifier: "1770-01", instruments: [] },
      record: [{ ref: "item:12", date: "2010-02-01", quote: choirQuote }],
    });
    expect(asked[0].prompt).not.toContain("not about the Harvest Fair");
    expect(result.verification).toContainEqual({ id: "subject:agenda-12", verdict: "states", reason: expect.any(String) });
    // Without that stored answer the finding is not a flag, however the result came to hold it.
    expect(investigationToFlags({ ...result, verification: result.verification.filter((v) => v.id !== "subject:agenda-12") }, fair)).toEqual([]);
  });

  it.each([
    ["related_context", "complete", []],
    ["same_subject", "complete", []],
    ["unclear", "incomplete", ["Judge lacks verified support: different_subject agenda-12"]],
  ])("keeps the entry when the blind check finds its record %s", async (relation, status, unmet) => {
    const { result } = await scripted(fairTurns(), otherSubject("agenda-12", ["s2"]), fairTools(), fair, {}, undefined, { relation, reason: "The choir sings at the fair." });
    expect(result.findings).toEqual([]);
    expect(result.status).toBe(status);
    expect(result.unmet).toEqual(unmet);
    expect(result.verification).toContainEqual({ id: "subject:agenda-12", verdict: "does_not_state", reason: `Blind check (${relation}): The choir sings at the fair.` });
    expect(investigationToFlags(result, fair)).toEqual([]);
  });

  // As a real run went: a "Discussed in another item" entry about the neighbouring bylaw was proposed for removal on
  // the strength of a hearing for this page's own bylaw, and the displayed reason contradicted its own evidence.
  describe("an entry shown as related context", () => {
    const townhouses: ReadPage = {
      title: "Rockland Road townhouses", heading: "Rockland Road townhouses (Bylaw No. 3027)", description: "", body: "Adopted April 19, 2022.",
      entries: [
        { key: "agenda-32", text: "Apr 19, 2022 · Council adopted Bylaw No. 3027." },
        { key: "agenda-31", text: "Feb 7, 2022 · Public hearing for Bylaw No. 3027." },
        { key: "mention-5077", text: "Feb 7, 2022 · Discussed in another item: Bylaw No. 3011 first reading." },
      ],
    };
    const hearing = "The Mayor opened the public hearing for Bylaw No. 3027 at 7:05 pm.";
    const neighbour = "That Council give Bylaw No. 3011 first reading. | RESULT: CARRIED";
    const own = "That Council adopt Bylaw No. 3027. | RESULT: CARRIED";
    /** `sectionItem`: the agenda item the records prove the hearing's minutes passage belongs to. */
    const tools = (sectionItem: string) => library(
      { topic: { title: "Rockland Road townhouses", identifier: "Bylaw 3027" }, rows: [{ meeting: "meeting:2", ref: "item:31", title: "Bylaw No. 3027 public hearing" }, { meeting: "meeting:2", ref: "item:32" }] },
      { "item:31": hearing, "item:32": "MOTION motion:32: " + own, "section:24397": hearing, "item:5077": "MOTION motion:5077: " + neighbour },
      [{ ref: "section:24397", date: "2022-02-07", meeting: "meeting:2", kind: "hearing" }, { ref: "item:5077", date: "2022-02-07", meeting: "meeting:2", kind: "reading" }],
      { "section:24397": sectionItem },
    );
    const h1 = { ...step, id: "h1", ref: "item:31", date: "2022-02-07", outcome: "hearing", action: "Council held a public hearing for Bylaw No. 3027.", conditions: "", quote: hearing };
    const h2 = { ...h1, id: "h2", ref: "section:24397" };
    const a1 = { ...step, id: "a1", ref: "item:32", date: "2022-04-19", outcome: "adopted", action: "Council adopted Bylaw No. 3027.", conditions: "", quote: own };
    const n1 = { ...step, id: "n1", ref: "item:5077", date: "2022-02-07", outcome: "reading", action: "Council gave Bylaw No. 3011 first reading.", conditions: "", quote: neighbour };
    const turns = (mention: string[]) => [
      { ...blank, status: "continue", calls: [call("history", { identifier: "Bylaw 3027" }), call("decisions", { identifier: "Bylaw 3027" }),
        call("meeting_outline", { meeting: "meeting:2" }), call("read", { ref: "item:31" }), call("read", { ref: "item:32" })] },
      { ...blank, status: "continue", calls: [call("read", { ref: "section:24397" }), call("read", { ref: "item:5077" })] },
      { ...blank, steps: [h1, h2, n1, a1] },
      { ...blank, answers: [{ key: "page", verdict: "stated", steps: ["a1"], looked: "" }, { key: "agenda-32", verdict: "stated", steps: ["a1"], looked: "" },
        { key: "agenda-31", verdict: "stated", steps: ["h1"], looked: "" },
        { key: "mention-5077", verdict: "stated", steps: mention, looked: "" }] },
      // Told that an entry's answer rests on another item's record, it has nothing to add.
      blank,
    ];
    const remove = (citations: string[]) => ({ findings: [{ key: "mention-5077", kind: "different_subject", citations,
      detail: "This entry is about Bylaw No. 3011, not the townhouses." }] });
    const subjectChecks = (requests: ProviderRequest[]) => requests.filter((r) => r.jsonSchema?.name === "matter_subject");

    it("is not removed on the strength of a record that is not its own", async () => {
      const { result, requests } = await scripted(turns(["h2"]), remove(["h2"]), tools("item:31"), townhouses);
      expect(result.findings).toEqual([]);
      // The entry's question stays open as well: the hearing, proved to be item 31's, says nothing of item 5077.
      expect(result.unmet).toEqual(["Answer mention-5077: cites no record of this entry's own: read item:5077 and cite what it says",
        "Judge lacks verified support: different_subject mention-5077"]);
      expect(investigationGaps(result.unmet)).toEqual(["One context entry (a mention in another item, or a related topic) was not checked against its own record.",
        "One possible problem was dropped because the evidence did not hold."]);
      expect(result.verification).toContainEqual({ id: "subject:mention-5077", verdict: "does_not_state", reason: "A cited passage is not from this entry's own record." });
      expect(subjectChecks(requests)).toHaveLength(0);
      expect(investigationToFlags(result, townhouses)).toEqual([]);
      expect(investigationReport(result, []).findings).toEqual([]);
    });

    it("is not removed when the words cited from its record are about this topic's own bylaw", async () => {
      const { result, requests } = await scripted(turns(["h2"]), remove(["h2"]), tools("item:5077"), townhouses);
      expect(result.findings).toEqual([]);
      // The record answers the question, so nothing is left open.
      expect(result.status).toBe("complete");
      expect(result.verification).toContainEqual({ id: "subject:mention-5077", verdict: "does_not_state", reason: "Rule: the cited words name Bylaw 3027, which this topic is about." });
      expect(subjectChecks(requests)).toHaveLength(0);
      expect(JSON.stringify(investigationReport(result, []))).not.toContain("not the townhouses");
    });

    it("is reported, not proposed for removal, when its own record is about the neighbouring bylaw", async () => {
      const { result, requests } = await scripted(turns(["n1"]), remove(["n1"]), tools("item:31"), townhouses);
      expect(result.status).toBe("complete");
      expect(subjectChecks(requests)).toHaveLength(0);
      expect(investigationToFlags(result, townhouses)).toEqual([]);
      expect(investigationReport(result, []).findings).toEqual([expect.objectContaining({
        kind: "different_subject", key: "mention-5077", flagged: false, suggestion: "",
        elsewhere: expect.stringContaining("shown as related context"), sources: [{ date: "2022-02-07", ref: "item:5077", quote: neighbour }] })]);
    });

    it("refuses the same on one of the topic's own entries, by rule and without asking a model", async () => {
      const judge = { findings: [{ key: "agenda-31", kind: "different_subject", citations: ["h1"], detail: "This entry is about a hearing, not the townhouses." }] };
      const { result, requests } = await scripted(turns(["n1"]), judge, tools("item:31"), townhouses);
      expect(result.findings).toEqual([]);
      expect(result.status).toBe("complete");
      expect(subjectChecks(requests)).toHaveLength(0);
    });
  });

  it.each([
    ["another entry's record", "agenda-12", ["s1"]],
    ["the page as a whole", "page", ["s1"]],
  ])("does not call an entry a different subject on the strength of %s", async (_why, key, citations) => {
    const { result } = await scripted(fairTurns(), otherSubject(key, citations), fairTools(), fair);
    expect(result.findings).toEqual([]);
    expect(result.unmet).toEqual([`Judge lacks verified support: different_subject ${key}`]);
    expect(investigationToFlags(result, fair)).toEqual([]);
    expect(investigationReport(result, []).gaps).toEqual(["One possible problem was dropped because the evidence did not hold."]);
  });

  it("puts the page's statements to the investigator once discovery has used its share of the time, and still reports what it proved", async () => {
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const tools = library({ topic: { title: "Penwood", identifier: null }, rows: [{ meeting: "meeting:2", ref: "section:8" }] },
        { "section:8": "Council April 1, 2022. Penwood. Approved with conditions. Registration." });
      const { result, turns } = await scripted(
        [
          { ...blank, status: "continue", calls: [call("read", { ref: "section:8" })] },  // a slow first turn: 35 of 60 seconds
          { ...blank, status: "continue", steps: [step], answers: answer.answers },
        ],
        { findings: [issue] }, tools, page, { timeoutMs: 60_000 },
        (n) => { now += n === 1 ? 35_000 : 15_000; },
      );
      expect(turns).toHaveLength(2);
      expect(turns[0].prompt).not.toContain("QUESTIONS");
      expect(turns[1].prompt).toContain("QUESTIONS");
      expect(result.status).toBe("incomplete");
      expect(result.unmet).toEqual(expect.arrayContaining(["Time budget reached", "Outline meeting:2"]));
      const flags = investigationToFlags(result, page);
      expect(flags).toEqual([expect.objectContaining({ finding: "contradicted_detail", problem: "wrong_detail", verdict: null })]);
      expect(investigationReport(result, flags).gaps).toEqual(expect.arrayContaining(["It ran out of time before it finished."]));
    } finally {
      clock.mockRestore();
    }
  });

  it("does the same once discovery has used its share of the turns", async () => {
    // The third turn is still discovering (it asks for more and does not finish); the fourth is shown the page anyway.
    const more = { ...blank, status: "continue", steps: [step], identifiers: [{ identifier: "Bylaw 901", where: "minutes" }], calls: [call("history", { identifier: "Bylaw 901" })] };
    const { result, requests } = await replay([discovery, read, more, { ...blank, answers: answer.answers }, states, { findings: [issue] }], { maxTurns: 5 });
    const turns = requests.filter((q) => q.jsonSchema?.name === "matter_investigate");
    expect(turns).toHaveLength(4);
    expect(turns[2].prompt).not.toContain("QUESTIONS");
    expect(turns[3].prompt).toContain("QUESTIONS");
    expect(result.status).toBe("complete");
    expect(investigationToFlags(result, page)).toHaveLength(1);
  });

  it("tells an editor why a run is incomplete without internal ids, and says so when it only waited", () => {
    expect(investigationGaps([
      "Turn budget exhausted", "History Bylaw 2011", "History 721 Station", "Outline meeting:44", "Follow or close: the 2022 amendment",
      "Follow or close: the covenant", "Answer agenda-5", "Unverified citation: s3", "search from 2022-03-01 to 2023-03-01", "Something new",
    ])).toEqual([
      "It reached its step limit before it had followed every lead.",
      "2 leads were not followed to the end, starting with: the 2022 amendment",
      "It did not look up every record that names Bylaw 2011 (and 1 more).",
      "It did not read the whole agenda of one filed meeting.",
      "It did not check the year after the last recorded step for a later decision (2022-03-01 to 2023-03-01).",
      "One cited passage did not prove what was claimed and was left out.",
      "One statement on the page was neither matched to a record nor searched for.",
      "One other check did not finish.",
    ]);
    const waited = { status: "incomplete" as const, pageDigest: "d", timing: { activeMs: 20_000, pausedMs: 1_700_000, wallMs: 1_720_000 }, findings: [],
      notes: { steps: [], identifiers: [], conflicts: [], answers: [], leads: [] }, ledger: [], unmet: ["Investigation deadline or cancellation"], verification: [], trace: [] };
    expect(investigationReport(waited, []).gaps).toEqual(["It was stopped after waiting about 28 minutes for other checks and fixes to finish."]);
  });
});
