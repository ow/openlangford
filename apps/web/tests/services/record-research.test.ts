import { describe, expect, it } from "vitest";
import { createClient } from "@supabase/supabase-js";
import { runWithAiRequestContext } from "../../app/services/ai/usage-sink.server";
import { prefetchQueries, readRecord, research } from "../../app/services/record-research.server";
import { primaryRecord } from "../../app/services/citation-gate.server";
import { legislativeProof } from "../../app/services/record-decisions.server";

it("prints a motion's agenda item title on its heading line, where it informs the rule and cannot be quoted (motion 7188)", async () => {
  const requests: URL[] = [];
  const db = createClient("https://test.supabase.co", "key", { global: { fetch: async (input) => {
    const url = new URL(String(input));
    requests.push(url);
    if (url.pathname.endsWith("/motions")) return Response.json({
      text_content: "That Council adopt Bylaw No. 1596.", result: "CARRIED", mover: null, seconder: null, meta: {}, agenda_item_id: 17188, votes: [],
      meetings: { meeting_date: "2015-10-19", title: "Regular Council" }, agenda_items: { title: "j) Bylaw No. 1596\n(FIRST READING)" },
    });
    throw new Error("Unexpected request");
  } } });
  const record = await readRecord(db, "motion:7188");
  expect(record).toBe("Motion at Regular Council (2015-10-19), agenda item 17188: j) Bylaw No. 1596 (FIRST READING)\nThat Council adopt Bylaw No. 1596.\nRESULT: CARRIED");
  expect(requests[0].searchParams.get("select")).toContain("agenda_items(title)");
  // The heading line is stripped before any quote is matched, so the title can never be cited as the record's words.
  expect(primaryRecord(record)).not.toContain("FIRST READING");
  // Read back by the rule, the row is a conflict and proves no adoption.
  expect(legislativeProof("That Council adopt Bylaw No. 1596.\nRESULT: CARRIED", { outcome: "adopted", action: "Council adopted Bylaw No. 1596." }, record)?.verdict).toBe("does_not_state");
});

it("points a disputed number at the filed meeting and reads its discussion before answering", async () => {
  const requests: URL[] = [];
  const prompts: string[] = [];
  const quote = "Just for clarification, it's 2.95%.";
  const ref = "transcript:230:2519.64";
  const db = createClient("https://test.supabase.co","key", {global:{fetch:async input=>{
    const url = new URL(String(input));
    requests.push(url);
    if (url.pathname.endsWith("/matters")) return Response.json({ id:916, municipality_id:1 });
    if (url.pathname.endsWith("/agenda_items")) return Response.json([{ id:3797, title:"Financial plan", discussion_start_time:2495, discussion_end_time:2539 }]);
    if (url.pathname.endsWith("/transcript_segments")) return Response.json([
      { meeting_id:230, start_time:2519.64, speaker_name:"Auto label", meetings:{meeting_date:"2022-04-19"}, text_content:quote },
    ]);
    throw new Error("Unexpected search");
  }}});
  const finding = { verdict:"supported", quote, ref, explanation:"Transcript clarifies the rate." };
  const answer = await runWithAiRequestContext({ staffStudio:{local:async req=>{
    prompts.push(req.prompt);
    const reply = prompts.length === 1 ? {thought:"Read the discussion.", actions:[{type:"read",ref,query:null}], finding:null}
      : {thought:"The percentage was spoken.", actions:[], finding};
    return {text:JSON.stringify(reply), inputTokens:100, outputTokens:10};
  }}},()=>research(db, "Did the speaker clarify the increase was 2.95%?", "", 2, undefined, undefined, undefined, {matterId:916,meetingIds:[158,230]}));
  expect(answer).toMatchObject({...finding,steps:2});
  expect(prompts[0]).toContain(ref);
  expect(prompts[0]).toContain("do not establish identity");
  expect(prompts[1]).toContain("Discussion of agenda item 3797: Financial plan");
  expect(prompts[1]).toContain("Auto label: "+quote);
  expect(requests).toHaveLength(4);
  expect(requests[1].searchParams.get("meeting_id")).toBe("in.(158,230)");
  expect(requests[3].searchParams.get("meeting_id")).toBe("eq.230");
});

describe("prefetchQueries", () => {
  const context = `This is the topic page /matters/x ("Development variance permit application for 3296 Jacklin Rd").\nTHE TOPIC'S SIGNED BYLAWS:\n…`;
  it("takes bylaw and file numbers, street addresses and the topic title from the question", () => {
    const q = `What was proposed at this step? The entry reads: "July 17, 2017 · Bylaw NO. 1695 "Langford Zoning Bylaw, Amendment No. 123" File No. Z16-0021 for 3296 Jacklin Rd".`;
    expect(prefetchQueries(q, context)).toEqual(["3296 Jacklin Rd", "Z16-0021", "1695", "Development variance permit application for 3296 Jacklin Rd"]);
  });
  it("finds an address with a two-word street name, and never more than four searches", () => {
    const q = `Is topic 2985 the same project? "667 Rockingham Road lot-width variance", "2543 Mill Hill Road", Bylaw No. 1200, Bylaw No. 1201, Bylaw No. 1202.`;
    const out = prefetchQueries(q, `This is the topic page /matters/b ("Building bylaw violation notice").`);
    expect(out).toHaveLength(4);
    expect(out).toContain("667 Rockingham Road");
    expect(out).toContain("2543 Mill Hill Road");
  });
  it("gives nothing for a question with no numbers, addresses or title", () => {
    expect(prefetchQueries("What happened?", "")).toEqual([]);
  });
});

it("tells an address check when a record read fails, not when a reference simply does not exist", async () => {
  let calls = 0;
  const db = createClient("https://test.supabase.co", "key", { global: { fetch: async () =>
    ++calls === 1 ? Response.json({ message: "read denied" }, { status: 403 }) : Response.json([]) } });
  const failures: number[] = [];
  for (const ref of ["motion:101", "motion:102"]) {
    expect(await readRecord(db, ref, () => failures.push(calls))).toBe(`No record ${ref}.`);
  }
  expect(failures).toEqual([1]);
});

it.each(["bylaws", "sources"])("distinguishes failed %s queries from empty search results", async table => {
  const { searchRecords } = await import("../../app/services/record-research.server");
  let failed = true;
  const db = createClient("https://test.supabase.co", "key", { global: { fetch: async input => {
    const path = new URL(String(input)).pathname;
    if (failed && path.endsWith("/" + table)) return Response.json({ message: "denied" }, { status: 403 });
    return Response.json([]);
  } } });
  let errors = 0;
  const onIncomplete = () => errors++;
  expect(await searchRecords(db, "Bylaw 1891", onIncomplete)).toEqual([]);
  expect(errors).toBe(1);
  failed = false;
  expect(await searchRecords(db, "Bylaw 1891", onIncomplete)).toEqual([]);
  expect(errors).toBe(1);
});

it.each(["bylaw", "source"])("reports failed %s record reads instead of silently treating them as absent", async kind => {
  let denied = true;
  const db = createClient("https://test.supabase.co", "key", { global: { fetch: async input => {
    const url = new URL(String(input));
    if (kind === "source" && url.searchParams.get("select") === "id") return Response.json([{ id: 1 }]);
    return denied ? Response.json({ message: "read denied" }, { status: 403 }) : Response.json([]);
  } } });
  let errors = 0;
  const incomplete = () => errors++;
  expect(await readRecord(db, kind + ":1", incomplete)).toBe("No record " + kind + ":1.");
  expect(errors).toBe(1);
  denied = false;
  expect(await readRecord(db, kind + ":1", incomplete)).toBe("No record " + kind + ":1.");
  expect(errors).toBe(1);
});

it.each(["retry", "no retry", "failed retry"])("distinguishes invalid query arguments from incomplete scoped research: %s", async scenario => {
  const db = createClient("https://test.supabase.co", "key", { global: { fetch: async input => {
    if (new URL(String(input)).pathname.endsWith("/matters")) return Response.json([{ id: 1, municipality_id: 1 }]);
    return scenario === "failed retry" ? Response.json({ message: "denied" }, { status: 403 }) : Response.json([]);
  } } });
  let errors = 0, turns = 0;
  const finding = await runWithAiRequestContext({ staffStudio: { local: async () => {
    turns++;
    const search = (query: string) => ({ thought: "Search", actions: [{ type: "search", query, ref: null }], finding: null });
    const final = { thought: "No matching records", actions: [], finding: { verdict: "not_found", quote: null, ref: null, explanation: "No matching record." } };
    const reply = turns === 1 ? search("x".repeat(251)) : turns === 2 && scenario !== "no retry" ? search("road closure") : final;
    return { text: JSON.stringify(reply), inputTokens: 100, outputTokens: 10 };
  } } }, () => research(db, "Did this happen?", "", 3, undefined, undefined, undefined, { matterId: 1, onIncomplete: () => errors++ }));
  expect(finding.verdict).toBe("not_found");
  expect(errors).toBe(scenario === "retry" ? 0 : scenario === "failed retry" ? 2 : 1);
});

it.each(["disabled", "embedding failed", "no vector", "empty", "RPC error", "RPC rejected"])("tracks only real failed semantic prefetch work: %s", async scenario => {
  const { setAiClientForTesting } = await import("../../app/services/ai/client.server");
  const { prefetch } = await import("../../app/services/record-research.server");
  setAiClientForTesting({
    isConfigured: () => scenario !== "disabled",
    embed: async () => {
      if (scenario === "embedding failed") throw Error("offline");
      if (scenario === "no vector") return [];
      return [[0.25, 0.5]];
    },
  } as any);
  let calls = 0, errors = 0;
  const db = {
    rpc: async () => {
      calls++;
      if (scenario === "RPC rejected") throw Error("offline");
      return scenario === "RPC error" ? { data: null, error: { message: "offline" } } : { data: [], error: null };
    },
  } as any;
  try {
    await prefetch(db, "What happened?", "", null, () => errors++);
    expect(calls).toBe(["disabled", "embedding failed", "no vector"].includes(scenario) ? 0 : 2);
    expect(errors).toBe(["disabled", "empty"].includes(scenario) ? 0 : ["embedding failed", "no vector"].includes(scenario) ? 1 : 2);
  } finally { setAiClientForTesting(null); }
});

it.each(["fixed", "still wrong", "out of turns"])("allows one in-budget property selector repair: %s", async scenario => {
  const db = createClient("https://test.supabase.co", "key", {global:{fetch:async()=>Response.json([])}});
  const prompts: string[] = [];
  const answer = await runWithAiRequestContext({ staffStudio: { local: async ({prompt}: any) => {
    prompts.push(prompt);
    const citations = prompts.length === 2 && scenario === "fixed" ? ["section:9191/3"] : ["section:9191/4"];
    const finding = { verdict:"supported", citations, quote:null, ref:null, explanation:"A vote." };
    return {text:JSON.stringify({thought:"",actions:[],finding}),inputTokens:1,outputTokens:1};
  }}}, () => research(db,"Is this correct?", "", scenario === "out of turns" ? 0 : 6, undefined, undefined, undefined,
    {labelledPassages:true, selectionError:() => "Wrong file."}));
  expect(prompts).toHaveLength(scenario === "out of turns" ? 1 : 2);
  if (prompts.length === 2) expect(prompts[1]).toContain("CITATION CHECK: Wrong file.");
  expect(answer.citations).toEqual([scenario === "fixed" ? "section:9191/3" : "section:9191/4"]);
});
