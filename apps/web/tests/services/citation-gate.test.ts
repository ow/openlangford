import { fixtureDates, fixtureProofContracts } from "./fixture-date-bindings";
import type { Passage } from "../../app/services/property-passages.server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { checkCitations, differentFile, quoteBacked } from "../../app/services/citation-gate.server";
import { recheckClaims, verifyAgainstRecords } from "../../app/services/page-verify.server";
import { applyRecheck } from "../../app/lib/page-recheck";

const { json, scope, research, readRecord } = vi.hoisted(() => ({ json: vi.fn(), scope: vi.fn(), research: vi.fn(), readRecord: vi.fn() }));
vi.mock("../../app/services/ai/index.server", () => ({ getAiClient: () => ({
  json: (call: any) => call.schemaName==="property_action_scope" ? scope(call) : fixtureProofContracts(call,json(call)),
}) }));
function scopeAs(kind: (id:string,claim:string) => "formal_action" | "implementation" | null) {
  scope.mockImplementation((call:any) => ({data:{claims:JSON.parse(call.prompt.split("CASES\n")[1]).map(({id,claim}:any)=>{
    const type=kind(id,claim);
    return {id,dates:fixtureDates(claim),actions:type ? [{fact:claim,kind:type}] : []};
  })}}));
}
beforeEach(()=>scopeAs(()=>null));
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
const primaryCalls = () => json.mock.calls.filter(([call])=>call.schemaName==="citation_entailment");
/** Existing unrelated fixtures don't claim completed real-world actions. */
function mockNoCompletedEvents(state:(id:string)=>string=()=>"established") {
  const primary = json.getMockImplementation();
  json.mockImplementation(async call => {
    if (call.schemaName !== "property_completion") return primary?.(call);
    const {cases}=JSON.parse(call.prompt.split("CASES\n")[1]);
    return {data:{findings:cases.map((c:{id:string})=>({id:c.id,siteState:"same_site",siteProof:null,decisionState:state(c.id),classification:"not_claimed",unsupportedActions:[],events:[]}))}};
  });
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

  // One topic (988 McCallum Road) holds two permits: TUP20-0006, issued in 2023, and TUP26-0007, only noticed in 2026.
  // The shape is from the review of #143; the wording of both motions is made up.
  const ISSUED = "That Council issue Temporary Use Permit No. TUP20-0006 for 988 McCallum Road for a period of three years.";
  const NOTICE = "That Council direct staff to provide notice that Council will consider issuing Temporary Use Permit No. TUP26-0007 for 988 McCallum Road.";
  const mccallum = `ITEM 3104 (2023-11-20): Temporary Use Permit - 988 McCallum Road
  MOTION: ${ISSUED} | RESULT: CARRIED | MOTION ID: 2013
ITEM 13767 (2026-12-08): Notice of Intent - Temporary Use Permit - 988 McCallum Road
  MOTION: ${NOTICE} | RESULT: CARRIED | MOTION ID: 9620`;

  it("never lets one permit's motion prove or contradict a statement about another permit in the same topic", async () => {
    const about2026 = { claim: 'Timeline row for item 13767, a step of the topic "Temporary Use Permits - 988 McCallum Road": Council issued the permit', subject: "Council issued permit TUP26-0007", record: mccallum };
    expect(differentFile({ id: "a", ...about2026, quote: ISSUED })).toBe("the statement is about TUP 26-0007 and the passage is about 20-0006");
    json.mockResolvedValue({ data: { verdicts: [{ id: "own", verdict: "states" }, { id: "same-file", verdict: "states" }] } });
    const verdicts = await checkCitations([
      { id: "supports", ...about2026, quote: ISSUED },
      { id: "contradicts", ...about2026, quote: ISSUED, relation: "contradicts" },
      { id: "correction", ...about2026, quote: ISSUED, relation: "correction" },
      // Read back on its own after a search, under a heading that names no permit.
      { id: "researched", ...about2026, quote: ISSUED, record: `RECORD motion:2013 (2023-11-20, Regular Council)\n${ISSUED} | RESULT: CARRIED`, heading: "RECORD motion:2013 (2023-11-20, Regular Council)" },
      // The row's own motion, and the 2020 permit's own statement, still go to the blind check.
      { id: "own", ...about2026, quote: NOTICE },
      { id: "same-file", claim: "Council issued the permit in 2023", subject: "Council issued TUP20-0006 in November 2023", record: mccallum, quote: ISSUED },
    ]);
    expect(Object.fromEntries(verdicts)).toEqual({
      supports: "does_not_state", contradicts: "does_not_state", correction: "does_not_state", researched: "does_not_state", own: "states", "same-file": "states",
    });
    // Decided by rule: the model was asked about the two compatible cases only.
    expect(json).toHaveBeenCalledTimes(1);
    expect(JSON.parse(json.mock.calls[0][0].prompt.split("CASES\n")[1]).map((c: any) => c.id)).toEqual(["own", "same-file"]);
  });

  it("reads a record's text before its title, so a mislabelled report moves nothing (4373 West Shore Parkway)", () => {
    // The staff report's title says TUP26-0007; its text and the motion are about TUP26-0005. Wording made up.
    const report = "RECORD section:31433 (2026-11-16, Staff Report - TUP26-0007 - 4373 West Shore Parkway)\nThe applicant has applied for Temporary Use Permit TUP26-0005 to allow outdoor storage at 4373 West Shore Parkway. Staff recommend that Council issue the permit for three years.";
    const ask = (subject: string, quote: string, record = report) => differentFile({ id: "a", claim: subject, subject, quote, record, heading: record.split("\n")[0] });
    const recommend = "Staff recommend that Council issue the permit for three years.";
    // The title alone does not make this passage about TUP26-0007.
    expect(ask("Staff recommended issuing TUP26-0007 for 988 McCallum Road", recommend)).toBe("the statement is about TUP 26-0007 and the passage is about 26-0005");
    // The file its text names is still provable from it.
    expect(ask("Staff recommended issuing TUP26-0005", recommend)).toBeNull();
    const issued = "That Council issue Temporary Use Permit No. TUP26-0005 for 4373 West Shore Parkway. | RESULT: CARRIED";
    const motion = `RECORD motion:3959 (2026-11-16, Staff Report - TUP26-0007 - 4373 West Shore Parkway)\n${issued}`;
    expect(ask("Council issued TUP26-0007", issued, motion)).toBe("the statement is about TUP 26-0007 and the passage is about 26-0005");
    expect(ask("Council issued TUP26-0005", issued, motion)).toBeNull();
  });

  it("keeps later proof of the same bylaw valid, and stays out of it when either side names no number", () => {
    const minutes = 'RECORD section:11654 (2020-06-29, Regular Council minutes)\n9. BYLAWS\n\na) BYLAW NO. 1891\n"Road Closure Bylaw No. 1891 (West Shore Parkway), 2020" (ADOPTION)\n\nThat Council adopt Bylaw 1891.\n\nCARRIED.';
    const ask = (subject: string | undefined, quote: string, record = minutes) => differentFile({ id: "a", claim: "x", subject, quote, record, heading: record.split("\n")[0] });
    expect(ask("ITEM 2486 (2020-06-29): BYLAWS a) BYLAW NO. 1891 - Road Closure Bylaw No. 1891 (ADOPTION)", "That Council adopt Bylaw 1891.")).toBeNull();
    expect(ask("The road closure bylaw came back for adoption", "That Council adopt Bylaw 1891.")).toBeNull();
    expect(ask(undefined, "That Council adopt Bylaw 1891.")).toBeNull();
    expect(ask("Council adopted Bylaw 1895", "That Council adopt Bylaw 1891.")).toBe("the statement is about Bylaw 1895 and the passage is about 1891");
    // A bylaw and a permit are different kinds of number and can belong to one application.
    expect(ask("Council approved DVP17-0017 and Bylaw 1891", "That Council adopt Bylaw 1891.")).toBeNull();
    // A statement about the bylaw being amended is not refused by the amending bylaw's motion.
    expect(ask("Council changed Elections Bylaw No. 1819", "That Council adopt Elections Bylaw No. 1819, Amendment No. 2, Bylaw No. 2267, 2026.",
      "RECORD motion:802 (2026-02-02)\nThat Council adopt Elections Bylaw No. 1819, Amendment No. 2, Bylaw No. 2267, 2026. | RESULT: CARRIED")).toBeNull();
    // A passage that names no permit is judged by the rest of its own record.
    const item = "ITEM 3104 (2023-11-20): Temporary Use Permit TUP20-0006 - 988 McCallum Road\n  MOTION: That the permit be issued. | RESULT: CARRIED | MOTION ID: 2013";
    expect(differentFile({ id: "a", claim: "x", subject: "Council issued TUP26-0007", quote: "That the permit be issued.", record: item })).toContain("20-0006");
    expect(differentFile({ id: "a", claim: "x", subject: "Council issued TUP20-0006", quote: "That the permit be issued.", record: item })).toBeNull();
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

it("rejects the whole set if one indexed citation is missing, proposed, misfiled or conflicts with its record heading", async () => {
  const claim = "Council adopted Bylaw No. 1891.";
  const heading = "ITEM 2486 (2020-06-29): BYLAW NO. 1891 (ADOPTION)";
  const motion = (id: number, quote: string, title = heading) => ({
    ref: "motion:" + id, heading: title, quote, record: title + "\n  MOTION: " + quote,
  });
  const valid = motion(1, "That Council adopt Bylaw No. 1891. | RESULT: CARRIED");
  const question = { claim, subject: claim, relation: "supports" as const, record: "", quote: null };
  const results = await checkCitations([
    { ...question, id: "missing", parts: [] },
    { ...question, id: "proposed", parts: [valid, motion(2, "That Council consider adopting Bylaw No. 1891. | RESULT: CARRIED")] },
    { ...question, id: "misfiled", parts: [valid, motion(3, "That Council adopt Bylaw No. 1895. | RESULT: CARRIED")] },
    { ...question, id: "conflict", parts: [valid, motion(4, valid.quote, "ITEM 3 (2020-06-29): BYLAW NO. 1891 (FIRST READING)")] },
    { ...question, id: "altered", parts: [valid, { ...valid, quote: "Altered citation wording." }] },
  ]);
  expect(Object.fromEntries(results)).toEqual({missing:"does_not_state",proposed:"only_proposes",misfiled:"does_not_state",conflict:"does_not_state",altered:"does_not_state"});
});

it("separates recommendation prose and report terms from the carried step without trusting other files", async () => {
  const heading = "ITEM 6206 (2020-06-08): BYLAW NO. 1891";
  const claim = "Council gave Bylaw No. 1891 three readings to close 32.8 m² of road.";
  const part = (ref: string, quote: string, title = heading) => ({ ref, heading: title, quote, record: title + "\n" + quote });
  const vote = part("motion:3644", "That Council give Bylaw No. 1891 first, second and third readings. | RESULT: CARRIED");
  const report = part("section:888", "Staff recommend that Council give Bylaw No. 1891 first, second and third readings. The closure contains 32.8 m².");
  const contextual = part("section:889", "Zoning Bylaw No. 300 applies. The closure contains 32.8 m².");
  const mixed = part("section:890", "Staff recommended that Council give three readings to the bylaw. MOVED BY: COUNCILLOR A SECONDED: COUNCILLOR B That Council give Bylaw No. 1891 first, second and third readings. CARRIED. The closure contains 32.8 m².",
    "SECTION 890 (2020-06-08): Unattached minutes");
  const bad = part("section:891", "Bylaw No. 1895 closes 32.8 m² on Leigh Road.");
  const question = { claim, subject: claim, relation: "supports" as const, record: "", quote: null, property: true };
  json.mockImplementation(async call => ({ data: { verdicts: JSON.parse(call.prompt.split("CASES\n")[1]).map((q: any) =>
    q.id === "proposed" ? { id:q.id, verdict:"only_proposes", proof:[] } : { id:q.id, verdict:"states",
      proof:[{fact:"gave Bylaw No. 1891 three readings", selector:q.passages[0].ref,
        quote:"That Council give Bylaw No. 1891 first, second and third readings.",effect:"reading",instrument:"Bylaw 1891",readings:["first","second","third"]},
        {fact:"32.8 m²",selector:q.passages.at(-1).ref,quote:"The closure contains 32.8 m².",effect:"recorded_fact",instrument:null,readings:[]}]} ) } }));
  mockNoCompletedEvents();
  const results = await checkCitations([
    {...question, id:"report", parts:[vote,report]},
    {...question, id:"zoning", parts:[vote,contextual]},
    {...question, id:"minutes", parts:[mixed]},
    {...question, id:"proposed", parts:[report]},
    {...question, id:"wrong", parts:[vote,bad]},
  ]);
  expect(Object.fromEntries(results)).toEqual({report:"states", zoning:"states", minutes:"states", proposed:"only_proposes", wrong:"does_not_state"});
  const judged = JSON.parse(primaryCalls().at(-1)![0].prompt.split("CASES\n")[1]);
  expect(judged[0].passages).toHaveLength(2);
});

it("independently distinguishes completed transfers, sales and payments from agreement, condition and permission", async () => {
  json.mockReset();
  const heading = "SECTION 11654 (2020-06-29): Unattached public minutes";
  const fixtures = [
    ["registration", "The transfer was registered on June 29.", "The transfer was registered when the registrar processed the deed on June 29.", "completed"],
    ["conveyance", "The land conveyance was recorded on June 29.", "The registrar recorded the land conveyance on June 29.", "completed"],
    ["sale", "Council sold 33 m² of land for $25,000.", "That Council enter into an agreement to sell the subject lands for $25,000. CARRIED.", "agreed"],
    ["closed", "Council sold the lot.", "That Council close the meeting to consider the acquisition or disposition of land. CARRIED.", "not_recorded"],
    ["paid", "The owner paid $25,000.", "The owner will pay $25,000 before the lands can be sold.", "intended"],
    ["deposit", "The owner deposited $5,000.", "The deposit may be paid in installments.", "authorized"],
    ["conditional", "The owner paid $25,000.", "If the owner paid $25,000, the City would transfer title.", "conditional"],
    ["condition2", "The land conveyance was recorded on June 29.", "Registration will occur on June 29 provided the full payment arrives.", "conditional"],
    ["negative", "The buyer secured title.", "As of June 29 the buyer had not secured title.", "not_recorded"],
    ["actual_money","The City received the $25,000 payment.","The City received the $25,000 payment when the cheque cleared.","completed"],
    ["actual_deposit","The $5,000 deposit was credited.","The $5,000 deposit was credited on June 29; the rest is due on July 1.","completed"],
    ["actual_sale","Council sold 33 m² for $25,000.","The 33 m² sale closed for $25,000 after receipt of the final payment.","completed"],
    ["agreement_only","Council agreed to sell the lot.","That Council enter into an agreement to sell the lot. CARRIED.","not_claimed"],
    ["receipt_motion","The City received the $25,000 payment.","That Council acknowledge that the City received the $25,000 payment yesterday. CARRIED.","completed"],
  ] as const;
  scopeAs(id=>id==="agreement_only" ? "formal_action" : "implementation");
  const tests=fixtures.map(([id,claim,quote])=>({id,claim,subject:claim,relation:"supports" as const,quote:null,record:"",property:true,
    parts:[{ref:"section:11654",heading,quote,record:heading+"\n"+quote}]}));
  // The initial semantic judge incorrectly accepts every event as an
  // ordinary recorded fact. The independent completion check sees the
  // full sources and classifies the implementation claims on its own.
  json.mockImplementation(async(call)=>{
    const input=JSON.parse(call.prompt.split("CASES\n")[1]);
    if(call.schemaName==="property_completion")return {data:{findings:input.cases.map((c:any)=>{
      const status=fixtures.find(([id])=>id===c.id)![3];
      const source=input.sources.find((p:any)=>p.id===c.sources[0]);
      return {id:c.id,siteState:"same_site",siteProof:null,decisionState:"established",classification:status==="not_claimed"?"not_claimed":"completed_events",unsupportedActions:[],events:status==="not_claimed"?[]:[{
        fact:c.claim,state:status,source:status==="not_recorded"?null:source.id,quote:status==="not_recorded"?null:source.passage,
      }]};
    })}};
    return {data:{verdicts:input.map((c:any)=>({id:c.id,verdict:"states",proof:[
      {fact:c.claim,selector:c.passages[0].ref,quote:c.passages[0].passage,effect:"recorded_fact",instrument:null,readings:[]},
    ]}))}};
  });
  const incomplete=vi.fn();
  const results=await checkCitations(tests,undefined,incomplete);
  const expected=Object.fromEntries(fixtures.map(([id,,,state])=>[id,["sale","receipt_motion"].includes(id)?"does_not_state":state==="completed"||state==="not_claimed"?"states":
    state==="not_recorded"?"does_not_state":"only_proposes"]));
  expect(Object.fromEntries(results)).toEqual(expected);
  expect(incomplete).not.toHaveBeenCalled();
  expect(primaryCalls()).toHaveLength(1);
  expect(json.mock.calls.filter(([c])=>c.schemaName==="property_completion")).toHaveLength(1);
  expect(JSON.parse(primaryCalls()[0][0].prompt.split("CASES\n")[1])).toHaveLength(fixtures.length-3);
});

it("never borrows an item's title for a quote in loose minutes", async () => {
  const quote = "That Council agree to sell a strip of land at 2770 Leigh Road for $25,000. CARRIED.";
  const record = `ITEM 2486 (2020-06-29): ADOPTION OF WEST SHORE PARKWAY BYLAW\n  MINUTES OR REPORT TEXT FROM THIS MEETING (section:11654; may concern other items): ${quote}`;
  json.mockResolvedValueOnce({data:{verdicts:[{id:"terms",verdict:"does_not_state"}]}});
  const result = await checkCitations([{id:"terms",claim:"Council agreed to sell West Shore Parkway for $25,000.",quote,record,property:true}]);
  expect(result.get("terms")).toBe("does_not_state");
  const [question] = JSON.parse(json.mock.calls.at(-1)![0].prompt.split("CASES\n")[1]);
  expect(question.heading).toContain("Unattached meeting text");
  expect(question.heading).not.toContain("WEST SHORE PARKWAY");
});

it("matches the decisive motion's identity before identical wording for every relation", async () => {
  const words = "That Council approve the amended development proposal.";
  const quote = words + " | RESULT: CARRIED";
  const heading = "Motion at Council (2023-04-03), agenda item 4869: Development proposal";
  const decision = { ref: "motion:2909", words, result: "CARRIED" };
  const q = { claim: "The motion passed.", record: heading + "\n" + quote, heading, quote, decision };
  const relations = ["supports", "contradicts", "correction"] as const;
  // Even an accepting judge cannot rescue an incorrect identity. The
  // correct ref makes a case eligible, not independently proved.
  json.mockReset().mockImplementation(async call => ({ data: { verdicts: JSON.parse(call.prompt.split("CASES\n")[1]).map(({ id }: { id: string }) =>
    ({ id, verdict: id === "judge-rejects" ? "does_not_state" : "states" })) } }));
  const results = await checkCitations([
    ...relations.map(relation => ({ ...q, id: "wrong-" + relation, relation, recordRef: "motion:2908" })),
    ...relations.map(relation => ({ ...q, id: "right-" + relation, relation, recordRef: "motion:2909" })),
    { ...q, id: "legacy", heading: "RECORD motion:2908", record: "RECORD motion:2908\n" + quote },
    { ...q, id: "unbacked", recordRef: "motion:2909", quote: words + " | RESULT: DEFEATED" },
    { ...q, id: "judge-rejects", recordRef: "motion:2909" },
  ]);
  for (const relation of relations) {
    expect(results.get("wrong-" + relation)).toBe("does_not_state");
    expect(results.get("right-" + relation)).toBe("states");
  }
  for (const id of ["legacy", "unbacked", "judge-rejects"]) expect(results.get(id)).toBe("does_not_state");
});

it("judges directions independently of headline words, clause order and formatting without treating a proposal as approval", async () => {
  json.mockReset();
  const heading = "ITEM 2711 (2025-03-03): Development fees";
  const first = "Consider first, second, and third readings to Bylaw Nos. 2120, 2121, 2122 and 2125";
  const second = "Instruct staff to bring back a revised fee schedule and engage a consultant";
  const motion = (words: string, result = "CARRIED") => words + " | RESULT: " + result;
  const direction = motion("THAT Council: 1. " + first + "; AND 2. " + second + ".");
  const variants = [
    direction, direction.replace("AND 2.", "AND    b)"), direction.replace("; AND 2.", "\nAND"),
    motion("THAT Council: " + second + " and then " + first + "."),
    motion("THAT Council: " + second + " — " + first + "."),
  ];
  const headlines = ["Council requested revised fees", "Staff were directed to revise fees",
    "A consultant review was commissioned", "Council tasked staff with revisions",
    "Council instructed staff to bring back a revised fee schedule"];
  const question = (id: string, headline: string, quote: string) => ({
    id, property:true, claim:"Timeline: Passed · " + headline, subject:"Passed · " + headline,
    timeline:{ badge:"Passed", narrative:headline }, relation:"supports" as const,
    record:"", quote:null, parts:[{ref:"motion:1743",heading,quote,record:heading + "\n  MOTION: " + quote}] as Passage[],
  });
  const positives = variants.map((quote,i)=> question("direction-"+i,headlines[i],quote));
  const invalid = ["Council authorized Bylaw No. 2120", "The property was rezoned", "Council endorsed Bylaw No. 2120",
    "Bylaw No. 2120 is now in force", "The bylaws cleared three stages", "Council gave all three readings"]
    .map((text,i)=> question("invalid-"+i,text,direction));
  const tests = [...positives, ...invalid, question("no-action",headlines[0],motion("THAT Council " + first + ".")),
    question("defeated",headlines[0],direction.replace("CARRIED","DEFEATED")),
    question("wrong-quote",headlines[0],direction), question("identity",headlines[0],direction)];
  // Intentionally over-accept legislative claims and provide a real proposed
  // clause as their proof; the blind second reviewer distinguishes them.
  json.mockImplementation(async call => ({data:{verdicts:JSON.parse(call.prompt.split("CASES\n")[1]).map((q:any) => ({
    id:q.id,verdict:"states",proof:[{
      fact:q.timeline.narrative,selector:q.id==="identity"?"section:999/1":q.passages[0].ref,
      quote:q.id.startsWith("invalid")?first:q.id==="wrong-quote"?second+" with a fabricated extra term":second,
      effect:q.id.startsWith("invalid")?(q.id.endsWith("4")||q.id.endsWith("5")?"reading":"adopted"):"direction",
      instrument:q.id.startsWith("invalid")?"Bylaw 2120":null,
      readings:q.id.endsWith("4")||q.id.endsWith("5")?["first","second","third"]:[],
    },{fact:q.timeline.badge,selector:"motion:1743",quote:q.id==="defeated"?"RESULT: DEFEATED":"RESULT: CARRIED",
        effect:"vote_outcome",instrument:null,readings:[]}],
  }))}}));
  tests.at(-1)!.parts[0].identity = [{selector:"section:999/1",heading:"Same numbered bylaw (identity only)",kind:"same_file",passage:second}];
  mockNoCompletedEvents(id=>id.startsWith("invalid")?"only_proposed":"established");
  const incomplete = vi.fn();
  const results = await checkCitations(tests,undefined,incomplete);
  for (const q of positives) expect(results.get(q.id),q.id).toBe("states");
  for (const q of invalid) expect(results.get(q.id),q.id).toBe("only_proposes");
  for (const id of ["no-action","defeated","identity"]) expect(results.get(id),id).toBe("does_not_state");
  expect(results.get("wrong-quote")).toBe("does_not_state");
  const asked = JSON.parse(json.mock.calls[0][0].prompt.split("CASES\n")[1]);
  expect(asked.find((q:any)=>q.id==="direction-2")).toMatchObject({requireProof:true,timeline:{badge:"Passed",narrative:headlines[2]}});
  expect(asked).toHaveLength(tests.length);
  expect(primaryCalls()).toHaveLength(2);
  expect(incomplete.mock.calls.map(([id])=>id)).toEqual(["no-action","wrong-quote","identity"]);
});

it("accepts an independently proved unfamiliar decision formulation, but not a known wrong stage", async () => {
  const heading = "ITEM 100 (2020-06-29): Bylaw No. 1891";
  const q = (id:string, words:string) => ({id,claim:"The bylaw was adopted.",subject:"Bylaw No. 1891 was adopted.",quote:null,record:"",
    property:true,relation:"supports" as const,parts:[{ref:"motion:1",heading,quote:words+" | RESULT: CARRIED",record:heading+"\n  MOTION: "+words+" | RESULT: CARRIED"}]});
  json.mockImplementation(async call=>({data:{verdicts:JSON.parse(call.prompt.split("CASES\n")[1]).map((q:any)=>({
    id:q.id,verdict:"states",proof:[{fact:q.claim,selector:"motion:1",quote:q.passages[0].passage.split(" | ")[0],
      effect:"adopted",instrument:"Bylaw 1891",readings:[]}],
  }))}}));
  mockNoCompletedEvents(id=>id==="first"?"different_stage":id==="proposed"?"only_proposed":"established");
  const results=await checkCitations([q("unrecognized","That Council complete the legislative process on Bylaw No. 1891."),
    q("first","That Council give Bylaw No. 1891 first reading."),q("proposed","That Council consider adopting Bylaw No. 1891.")]);
  expect(Object.fromEntries(results)).toEqual({unrecognized:"states",first:"does_not_state",proposed:"only_proposes"});
});

it("keeps a genuine same-vote record conflict even on a heading recovered as identity context", async () => {
  const { markPassages, citedPassages } = await import("../../app/services/property-passages.server");
  const scope = new Map(), alias = new Map();
  const index = new Map([["one", scope], ["two", alias]]);
  const vote = "That Council adopt Bylaw No. 1661.";
  const heading = "SECTION 9191 (2016-12-05): Unattached minutes of Regular Council";
  const minutes = "BYLAW NO. 1661 (ADOPTION) MOVED BY: A SECONDED: B " + vote + " CARRIED";
  markPassages(scope,"motion:1277","ITEM 2006 (2016-12-05): Bylaw No. 1661",vote + " | RESULT: CARRIED",[],127);
  markPassages(scope,"section:9191",heading,minutes,[],127);
  const disputed = "ITEM 2007 (2016-12-05): Bylaw No. 1661 (FIRST READING)\n  MOTION: " + vote + " | RESULT: CARRIED";
  markPassages(alias,"section:9191",heading,minutes,[disputed],127);
  const parts = citedPassages(index,"one",["motion:1277"]);
  expect(parts[0].identity?.[0].selector).toBe("section:9191/1");
  json.mockReset().mockResolvedValue({ data: {verdicts:[{id:"adoption",verdict:"states",
    proof:[{fact:"Council adopted Bylaw No. 1661.",selector:"motion:1277",quote:vote,effect:"adopted",instrument:"Bylaw 1661",readings:[]}]}]} });
  mockNoCompletedEvents(()=>"conflicting_record");
  const result = await checkCitations([{ id:"adoption", claim:"Council adopted Bylaw No. 1661.", property:true,
    relation:"supports", quote:null, record:"", parts }]);
  expect(result.get("adoption")).toBe("does_not_state");
  expect(json).toHaveBeenCalledTimes(2);
  for(const [call] of json.mock.calls) expect(call.prompt).toContain("Bylaw No. 1661 (FIRST READING)");
});

it("recognizes short printed outcomes, including a defeated or withdrawn direction, without a schema repair", async () => {
  json.mockReset();
  const heading = "ITEM 1 (2025-03-03): Bylaw No. 2120";
  const make = (result:string, headline:string, badge?:string) => {
    const quote = "That Council direct staff to prepare Bylaw No. 2120. | RESULT: " + result;
    return {id:result,claim:headline,property:true,relation:"supports" as const,quote:null,record:"",
      ...(badge ? {timeline:{badge,narrative:headline}} : {}),
      parts:[{ref:"motion:1",heading,quote,record:heading+"\n  MOTION: "+quote}]};
  };
  const tests = [make("DEFEATED","Council rejected the proposal to prepare the bylaw","Defeated"),
    make("WITHDRAWN","The proposal was withdrawn"),make("TABLED","Council postponed consideration","Postponed"),
    make("CARRIED","Council agreed to prepare the bylaw","Passed"),make("NOT CARRIED","The proposal passed","Passed")];
  json.mockImplementation(async call=>({data:{verdicts:JSON.parse(call.prompt.split("CASES\n")[1]).map((q:any)=>({
    id:q.id,verdict:"states",proof:[{fact:q.timeline?.badge??q.claim,selector:"motion:1",
      quote:q.id,effect:"vote_outcome",instrument:null,readings:[]},
      ...(q.timeline?[{fact:q.timeline.narrative,selector:"motion:1",quote:q.id,effect:"vote_outcome",instrument:null,readings:[]}]:[])],
  }))}}));
  mockNoCompletedEvents();
  const result = await checkCitations(tests);
  expect(Object.fromEntries(result)).toEqual({DEFEATED:"states",WITHDRAWN:"states",TABLED:"states",CARRIED:"states","NOT CARRIED":"does_not_state"});
  expect(primaryCalls()).toHaveLength(1);
});

it("repairs a missing exact proof once instead of changing a substantive finding", async () => {
  json.mockReset();
  const quote="The application was added to the agenda for consideration.";
  const q=(id:string)=>({id,claim:quote,property:true,relation:"supports" as const,quote,record:quote});
  json.mockResolvedValueOnce({data:{verdicts:[{id:"repair",verdict:"states",proof:[]},{id:"no",verdict:"does_not_state",proof:[]}]}})
    .mockResolvedValueOnce({data:{verdicts:[{id:"repair",verdict:"states",
      proof:[{fact:quote,selector:"quoted_record",quote,effect:"proposal",instrument:null,readings:[]}]}]}});
  mockNoCompletedEvents();
  const incomplete = vi.fn();
  expect(Object.fromEntries(await checkCitations([q("repair"),q("no")],undefined,incomplete))).toEqual({repair:"states",no:"does_not_state"});
  expect(JSON.parse(json.mock.calls[1][0].prompt.split("CASES\n")[1]).map((c:{id:string})=>c.id)).toEqual(["repair"]);
  expect(incomplete).not.toHaveBeenCalled();
});

it("requires proof of the badge and the narrative from the main vote, not a separate vote", async () => {
  json.mockReset();
  const heading="ITEM 1 (2025-03-03): Bylaw No. 2120";
  const words="That Council direct staff to prepare Bylaw No. 2120.";
  const part=(id:number,text:string,result:string)=>{const quote=text+" | RESULT: "+result;
    return {ref:"motion:"+id,heading,quote,record:heading+"\n  MOTION: "+quote};};
  const q={id:"x",claim:"Passed · Council requested preparation",timeline:{badge:"Passed",narrative:"Council requested preparation"},
    decision:{ref:"motion:2",words,result:"CARRIED"},record:"",quote:null,property:true,relation:"supports" as const,
    parts:[part(1,"That Council consider an unrelated scheduling change.","CARRIED"),part(2,words,"CARRIED")]};
  const fact={fact:q.timeline.narrative,selector:"motion:2",quote:words,effect:"direction",instrument:null,readings:[]};
  const badge={fact:q.timeline.badge,selector:"motion:2",quote:"RESULT: CARRIED",effect:"vote_outcome",instrument:null,readings:[]};
  for (const [proof,expected] of [
    [[badge],"does_not_state"], [[fact],"does_not_state"],
    [[fact,{...badge,selector:"motion:1"}],"does_not_state"], [[fact,badge],"states"],
  ] as const) {
    json.mockReset().mockResolvedValue({data:{verdicts:[{id:"x",verdict:"states",proof}]}});
    mockNoCompletedEvents();
    expect((await checkCitations([q])).get("x")).toBe(expected);
  }
});

it("batches completion review once and sends shared primary excerpts once, not the property corpus",async()=>{
  json.mockReset();
  const quote = "Staff reported that the deed had been registered on June 29. " + "A nearby unrelated report discusses a blueprint. ".repeat(36);
  const heading = "SECTION 11654 (2020-06-29): Unattached minutes";
  const q = (id:string) => ({id,claim:"The deed was registered on June 29.",subject:"The deed was registered on June 29.",
    relation:"supports" as const,property:true,quote:null,record:"OMITTED COMPLETE CORPUS " + "x".repeat(3000),
    parts:[{ref:"section:11654",selector:"section:11654/1",heading,quote,record:heading+"\n"+quote}]});
  const questions = Array.from({length:20},(_,i)=>q("claim-"+i));
  json.mockImplementation(async call=>{
    const payload=JSON.parse(call.prompt.split("CASES\n")[1]);
    if(call.schemaName==="property_completion"){
      expect(payload.cases).toHaveLength(20);
      expect(payload.sources).toHaveLength(1);
      expect(call.prompt).not.toContain("OMITTED COMPLETE CORPUS");
      return {data:{findings:payload.cases.map((c:any)=>({id:c.id,siteState:"same_site",siteProof:null,decisionState:"established",classification:"completed_events",unsupportedActions:[],events:[
        {fact:c.claim,state:"completed",source:c.sources[0],quote:"Staff reported that the deed had been registered on June 29."},
      ]}))}};
    }
    return {data:{verdicts:payload.map((c:any)=>({id:c.id,verdict:"states",proof:[
      {fact:c.claim,selector:"section:11654/1",quote:"Staff reported that the deed had been registered on June 29.",
        effect:"completed_event",instrument:null,readings:[]},
    ]}))}};
  });
  const results=await checkCitations(questions);
  expect([...results.values()]).toEqual(questions.map(()=> "states"));
  expect(json.mock.calls).toHaveLength(2);
  const [primary,completion]=json.mock.calls.map(([call])=>call.prompt.length);
  expect(completion).toBeLessThan(primary/3);
  console.log("20 shared-source completion checks: 1 citation batch / 1 completion batch; primary prompt",primary,"characters, completion",completion,"characters.");
});

it("rejects missing or cross-question completion evidence and retries only unfinished findings",async()=>{
  json.mockReset();
  const heading="SECTION 200 (2020-06-29): Unattached minutes";
  const q=(id:string,quote:string)=>({id,claim:"The buyer received title.",subject:"The buyer received title.",property:true,
    relation:"supports" as const,record:"",quote:null,parts:[{ref:"section:"+id,heading,quote,record:heading+"\n"+quote}]});
  const cases=[q("1","Staff confirmed that the buyer received title yesterday."),
    q("2","That Council enter into an agreement to transfer title. CARRIED.")];
  const controller=new AbortController();
  let independent=0;
  json.mockImplementation(async call=>{
    const payload=JSON.parse(call.prompt.split("CASES\n")[1]);
    if(call.schemaName!=="property_completion")return {data:{verdicts:payload.map((c:any)=>({
      id:c.id,verdict:"states",proof:[{fact:c.claim,selector:c.passages[0].ref,quote:c.passages[0].passage,
        effect:"recorded_fact",instrument:null,readings:[]}],
    }))}};
    independent++;
    if(independent===2){
      expect(payload.cases.map((c:any)=>c.id)).toEqual(["2"]);
      controller.abort();
      throw new Error("timeout");
    }
    const first=payload.sources[0];
    return {data:{findings:payload.cases.map((c:any)=>({id:c.id,siteState:"same_site",siteProof:null,decisionState:"established",classification:"completed_events",
      unsupportedActions:[],events:[{fact:c.claim,state:"completed",source:first.id,quote:first.passage}]}))}};
  });
  const incomplete=vi.fn();
  expect(Object.fromEntries(await checkCitations(cases,controller.signal,incomplete))).toEqual({"1":"states","2":"does_not_state"});
  expect(incomplete.mock.calls.map(([id])=>id)).toEqual(["2"]);
  expect(primaryCalls()).toHaveLength(1);
  expect(independent).toBe(2);
});

it("requires each independently declared completed event and doesn't let a vote result stand in for completion",async()=>{
  json.mockReset();
  const quote="Staff received the signed deed on June 29. The City paid $25,000.";
  const heading="SECTION 100 (2020-06-29): Unattached minutes";
  const claim="The deed was received and the $25,000 was paid.";
  const q={id:"settlement",claim,property:true,relation:"supports" as const,record:"",quote:null,
    parts:[{ref:"section:100",heading,quote,record:heading+"\n"+quote},
      {ref:"motion:101",heading,quote:"Council authorized the disbursement. | RESULT: CARRIED",record:heading+"\nCouncil authorized the disbursement. | RESULT: CARRIED"}]};
  const first={data:{verdicts:[{id:q.id,verdict:"states",proof:[
    {fact:"The deed was received",selector:"section:100",quote:"Staff received the signed deed on June 29.",effect:"completed_event",instrument:null,readings:[]},
    {fact:"the $25,000 was paid",selector:"section:100",quote:"The City paid $25,000.",effect:"completed_event",instrument:null,readings:[]},
  ]}]}};
  json.mockImplementation(async call=>{
    if(call.schemaName!=="property_completion")return first;
    // The second judge misses the payment claim entirely. A valid deed
    // finding cannot silently certify the additional transaction.
    return {data:{findings:[{id:q.id,siteState:"same_site",siteProof:null,decisionState:"established",classification:"completed_events",unsupportedActions:[],events:[
      {fact:"The deed was received",state:"completed",source:"e1",quote:"Staff received the signed deed on June 29."},
    ]}]}};
  });
  const incomplete=vi.fn();
  expect((await checkCitations([q],undefined,incomplete)).get(q.id)).toBe("does_not_state");
  expect(incomplete).toHaveBeenCalledWith(q.id);
  expect(json.mock.calls.filter(([c])=>c.schemaName==="property_completion")).toHaveLength(2);
  json.mockReset().mockImplementation(async call=>{
    if(call.schemaName!=="property_completion")return first;
    return {data:{findings:[{id:q.id,siteState:"same_site",siteProof:null,decisionState:"established",classification:"completed_events",unsupportedActions:[],events:[
      {fact:"The deed was received",state:"completed",source:"e1",quote:"Staff received the signed deed on June 29."},
      {fact:"the $25,000 was paid",state:"completed",source:"e2",quote:"CARRIED"},
    ]}]}};
  });
  expect((await checkCitations([q])).get(q.id)).toBe("does_not_state");
});

it("normalizes typesetting in exact proof excerpts without changing identifiers or figures; repairs only true malformed evidence",async()=>{
  json.mockReset();
  const heading="ITEM 1 (2025-03-03): Bylaw No. 2120";
  const words="That Council direct staff to revise the owner’s schedule – for Bylaw No. 2120 – to $43.50.";
  const narrative="Council directed staff to revise the owner’s schedule — to $43.50";
  const quote=words+" | RESULT: CARRIED";
  const q=(id:string)=>({id,claim:"Passed · "+narrative,subject:narrative,
    timeline:{badge:"Passed",narrative},property:true,relation:"supports" as const,quote:null,record:"",
    parts:[{ref:"motion:1",heading,quote,record:heading+"\n  MOTION: "+quote}]});
  const ids=["typography","wrong-id","wrong-amount","splice","badge-label","missing-badge","wrong-instrument"];
  const valid={fact:"Council directed staff to revise the owner's schedule - to $43.50.",
    selector:"motion:1",quote:"That Council direct staff to revise the owner's schedule - for Bylaw No. 2120 - to $43.50.",
    effect:"direction",instrument:null,readings:[]};
  const badge={fact:"Passed.",selector:"motion:1",quote:"RESULT: CARRIED",effect:"vote_outcome",instrument:null,readings:[]};
  json.mockImplementation(async call=>{
    const questions=JSON.parse(call.prompt.split("CASES\n")[1]);
    if(call.schemaName==="property_completion")return {data:{findings:questions.cases.map((c:any)=>({id:c.id,siteState:"same_site",siteProof:null,decisionState:"established",classification:"not_claimed",events:[],unsupportedActions:[]}))}};
    return {data:{verdicts:questions.map((c:any)=>({
      id:c.id,verdict:"states",proof:c.repair?[valid,badge]:
      [
        {...valid,...(c.id==="wrong-id"?{selector:"motion:99"}:c.id==="wrong-amount"?{quote:valid.quote.replace("43.50","43")}:
          c.id==="splice"?{quote:"That Council direct staff to revise the owner’s schedule to $43.50."}:
          c.id==="wrong-instrument"?{effect:"reading",instrument:"Bylaw 2119",readings:["first"]}:{})},
        ...(c.id==="missing-badge"?[]:[{...badge,...(c.id==="badge-label"?{quote:"Passed"}:{})}]),
      ],
    }))}};
  });
  const incomplete=vi.fn();
  const results=await checkCitations(ids.map(q),undefined,incomplete);
  expect(Object.fromEntries(results)).toEqual(Object.fromEntries(ids.map(id=>[id,id==="wrong-instrument"?"does_not_state":"states"])));
  expect(incomplete).not.toHaveBeenCalled();
  const repaired=JSON.parse(primaryCalls()[1][0].prompt.split("CASES\n")[1]);
  expect(repaired.map((c:any)=>c.id)).toEqual(["wrong-id","wrong-amount","splice","badge-label","missing-badge"]);
  expect(repaired.find((c:any)=>c.id==="wrong-id").repair).toContain("Do not invent a reference");
  expect(repaired.find((c:any)=>c.id==="wrong-amount").repair).toContain("change a number");
  expect(repaired.find((c:any)=>c.id==="splice").repair).toContain("Do not splice");
  expect(repaired.find((c:any)=>c.id==="badge-label").repair).toContain("literal outcome");
  expect(repaired.find((c:any)=>c.id==="missing-badge").repair).toContain("separate vote_outcome");
});

it("allows only a selected motion's heading as extra navigation context, never proof of the decision",async()=>{
  json.mockReset();
  const heading="ITEM 2176 (2016-06-01): REPORTS b) Bylaw No. 1641 & 1642 - Application to rezone 647 and 667 Redington Avenue and 2478 and 2482 Selwyn Road";
  const words="That Council: 1. Consider first reading to Bylaw Nos. 1641 and 1642; 2. Require the applicant to enter into a contract to construct the trail.";
  const narrative="Council set conditions for Redington and Selwyn development · Part of Redington Avenue and Selwyn Road rezoning";
  const quote=words+" | RESULT: CARRIED";
  const q=(id:string)=>({id,claim:'Timeline row for item 2176, a step of the topic "Rezoning for 647 & 667 Redington Ave and 2478 & 2482 Selwyn Rd": Passed · '+narrative,
    timeline:{badge:"Passed",narrative},subject:narrative,property:true,relation:"supports" as const,record:"",quote:null,
    parts:[{ref:"motion:1414",heading,quote,record:heading+"\n  MOTION: "+quote}]});
  const badge={fact:"Passed",selector:"motion:1414",quote:"RESULT: CARRIED",effect:"vote_outcome",instrument:null,readings:[]};
  const action={fact:"Council set conditions for Redington and Selwyn development",selector:"motion:1414",
    quote:"Require the applicant to enter into a contract to construct the trail.",effect:"direction",instrument:null,readings:[]};
  const navigation={fact:"Part of Redington Avenue and Selwyn Road rezoning",selector:"motion:1414",quote:heading,
    effect:"recorded_fact",instrument:null,readings:[]};
  json.mockImplementation(async call=>{
    const input=JSON.parse(call.prompt.split("CASES\n")[1]);
    if(call.schemaName==="property_completion")return {data:{findings:input.cases.map((c:any)=>({id:c.id,siteState:"same_site",siteProof:null,decisionState:"established",classification:"not_claimed",events:[],unsupportedActions:[]}))}};
    return {data:{verdicts:input.map((c:any)=>({id:c.id,verdict:"states",proof:c.id==="alone"?[badge,navigation]:
      c.id==="heading-as-action"?[badge,{...navigation,fact:action.fact}]:
      [badge,action,navigation,{...navigation,fact:'a step of the topic "Rezoning for 647 & 667 Redington Ave and 2478 & 2482 Selwyn Rd"'}]}))}};
  });
  const incomplete=vi.fn();
  expect(Object.fromEntries(await checkCitations([q("ok"),q("alone"),q("heading-as-action")],undefined,incomplete)))
    .toEqual({ok:"states",alone:"does_not_state","heading-as-action":"does_not_state"});
  expect(primaryCalls()).toHaveLength(2);
  expect(JSON.parse(primaryCalls()[1][0].prompt.split("CASES\n")[1]).map((c:any)=>c.id)).toEqual(["alone","heading-as-action"]);
});

it("independent narrow action audit refuses generic effect labels and an unproved second action without duplicating positive proofs",async()=>{
  json.mockReset();
  const words="That Council: 1. Consider first, second and third readings to Bylaw No. 2120; 2. Direct staff to review the fee schedule.";
  const quote=words+" | RESULT: CARRIED";
  const heading="ITEM 7 (2025-03-03): Bylaw No. 2120";
  const q=(id:string,narrative:string)=>({id,claim:"Passed · "+narrative,property:true,
    timeline:{badge:"Passed",narrative},quote:null,record:"",relation:"supports" as const,
    parts:[{ref:"motion:1",heading,quote,record:heading+"\n  MOTION: "+quote}]});
  const fixtures=[q("generic","Council gave three readings"),q("direction","Council gave three readings"),q("half","Council directed staff to review fees and adopted Bylaw No. 2120"),q("ok","Council directed staff to review fees")];
  json.mockImplementation(async call=>{
    const input=JSON.parse(call.prompt.split("CASES\n")[1]);
    if(call.schemaName==="property_completion")return {data:{findings:input.cases.map((c:any)=>({
      id:c.id,siteState:"same_site",siteProof:null,decisionState:"established",classification:"not_claimed",events:[],unsupportedActions:c.id==="ok"?[]:[{
        fact:c.id==="half"?"adopted Bylaw No. 2120":"Council gave three readings",
        verdict:c.id==="half"?"does_not_state":"only_proposes",source:c.sources[0],
        quote:"Consider first, second and third readings to Bylaw No. 2120",
      }],
    }))}};
    return {data:{verdicts:input.map((c:any)=>({id:c.id,verdict:"states",proof:[
      {fact:"Passed",selector:"motion:1",quote:"CARRIED",effect:"vote_outcome",instrument:null,readings:[]},
      {fact:c.id==="half"?"Council directed staff to review fees":c.timeline.narrative,selector:"motion:1",
        quote:c.id.startsWith("generic")||c.id==="direction"?"Consider first, second and third readings to Bylaw No. 2120":"Direct staff to review the fee schedule.",
        effect:c.id==="generic"?"recorded_fact":"direction",instrument:null,readings:[]},
    ]}))}};
  });
  const incomplete=vi.fn();
  expect(Object.fromEntries(await checkCitations(fixtures,undefined,incomplete))).toEqual({
    generic:"only_proposes",direction:"only_proposes",half:"does_not_state",ok:"states"});
  expect(incomplete).not.toHaveBeenCalled();
  expect(json.mock.calls).toHaveLength(2);
});

it("does not lose independently proved contradictions or corrections when a separate property's proof schema fails",async()=>{
  json.mockReset();
  const quote="That Council give Bylaw No. 2120 first reading. CARRIED.";
  const actual="Council gave Bylaw No. 2120 first reading.";
  const q={claim:"The bylaw was adopted",subject:"Bylaw No. 2120 was adopted",quote,record:quote,property:true};
  json.mockImplementation(async call=>{
    const cases=JSON.parse(call.prompt.split("CASES\n")[1]);
    if(call.schemaName==="property_relation_audit")return {data:{findings:cases.map((c:any)=>({
      id:c.id,verdict:"states",assertion:actual,quote,removalOnly:false,
    }))}};
    if(call.schemaName==="property_completion")return {data:{findings:cases.cases.map((c:any)=>({
      id:c.id,siteState:"not_supplied",siteProof:null,decisionState:"established",classification:"not_claimed",events:[],unsupportedActions:[],
    }))}};
    if(cases.some((c:any)=>c.id==="support"))throw Object.assign(new Error("invalid proof schema"),{kind:"schema"});
    return {data:{verdicts:cases.map((c:any)=>({id:c.id,verdict:"states",...(c.requireProof?{proof:[{
      fact:actual,selector:"quoted_record",quote,effect:"reading",instrument:"Bylaw 2120",readings:["first"],
    }]}:{})}))}};
  });
  const incomplete=vi.fn();
  const results=await checkCitations([{...q,id:"correct",claim:"Original statement: The bylaw was adopted. Correction: "+actual,relation:"correction"},{...q,id:"contra",relation:"contradicts"},
    {...q,id:"support",relation:"supports"}],undefined,incomplete);
  expect(Object.fromEntries(results)).toEqual({correct:"states",contra:"states",support:"does_not_state"});
  expect(incomplete.mock.calls.map(([id])=>id)).toEqual(["support"]);
  expect(primaryCalls()).toHaveLength(4);
});


it("requires transaction evidence apart from the vote even when both model judgments overclaim",async()=>{
  const heading="ITEM 62 (2020-06-29): Road closure";
  const vote="That Council enter into an agreement to sell the strip of road for $25,000. | RESULT: CARRIED";
  const conditional="That Council authorize the transfer if the owner pays $25,000. | RESULT: CARRIED";
  const report="The strip of road has an area of 33 m².";
  const part=(ref:string,quote:string)=>({ref,heading,quote,record:heading+"\n"+quote});
  const q=(id:string,claim:string,parts:ReturnType<typeof part>[])=>({id,claim,subject:claim,quote:null,record:"",relation:"supports" as const,property:true,parts});
  scopeAs(id=>["agreement","awarded"].includes(id)?"formal_action":"implementation");
  const fixtures=[
    q("sole-sale","Council sold 33 m² for $25,000.",[part("motion:1",vote)]),
    q("sole-transfer","The transfer was registered on June 29.",[part("motion:2",conditional)]),
    q("sale-plus-report","Council sold 33 m² for $25,000.",[part("motion:1",vote),part("section:2",report)]),
    q("reported-but-mislabelled","Council sold 33 m² for $25,000.",[part("section:2",report),part("motion:1",vote)]),
    q("conveyance","The land conveyance was recorded on June 29.",[part("motion:1",vote)]),
    q("agreement","Council agreed to sell the strip of road for $25,000.",[part("motion:1",vote)]),
    q("awarded","Council awarded a contract.",[part("motion:3","That Council award the paving contract. | RESULT: CARRIED")]),
    q("performance","The contractor completed the paving.",[part("motion:3","That Council award the paving contract. | RESULT: CARRIED")]),
    q("registered","The transfer was registered on June 29.",[part("section:4","The land conveyance was recorded on June 29.")]),
  ];
  json.mockReset().mockImplementation(async call=>{
    const input=JSON.parse(call.prompt.split("CASES\n")[1]);
    if(call.schemaName==="property_completion")return {data:{findings:input.cases.map((c:any)=>{
      const source=input.sources.find((s:any)=>s.id===c.sources[0]);
      // The two models miss the sale in the report and mistake the
      // operative vote as reporting completion on the novel phrasing.
      const completed=["conveyance","performance","registered"].includes(c.id);
      return {id:c.id,siteState:"same_site",siteProof:null,decisionState:"established",classification:completed?"completed_events":"not_claimed",unsupportedActions:[],
        events:completed?[{fact:c.claim,state:"completed",source:source.id,quote:source.passage}]:[]};
    })}};
    return {data:{verdicts:input.map((c:any)=>({id:c.id,verdict:"states",proof:[
      {fact:c.claim,selector:c.passages[0].ref,quote:c.passages[0].passage,
        effect:c.id==="awarded"?"other_decision":c.id==="performance"?"completed_event":"recorded_fact",instrument:null,readings:[]},
    ]}))}};
  });
  const incomplete=vi.fn();
  expect(Object.fromEntries(await checkCitations(fixtures,undefined,incomplete))).toEqual({
    "sole-sale":"does_not_state","sole-transfer":"does_not_state","sale-plus-report":"does_not_state",
    "reported-but-mislabelled":"does_not_state",conveyance:"does_not_state",agreement:"states",awarded:"states",
    performance:"does_not_state",registered:"states",
  });
  expect(incomplete).not.toHaveBeenCalled();
  expect(JSON.parse(primaryCalls()[0][0].prompt.split("CASES\n")[1]).map((q:any)=>q.id)).not.toContain("sole-sale");
});

it("retains a structurally proved formal permit issuance and recommendation despite a completion classification error",async()=>{
  const permit="That Development Variance Permit No. DVP17-0017 be issued by the Council to reduce the front lot line setback from 7.5m to 5.2m at 2895 West Shore Parkway subject to the following terms and conditions: [site developed in accordance with site plan; conditions imposed under Section 498].";
  const recommendation="That the Planning, Zoning and Affordable Housing Committee recommend that Council: 1. Direct staff to proceed with consideration of the following variances for 2895 West Shore Parkway.";
  const make=(id:string,headline:string,words:string,ref:string)=>({id,claim:headline,property:true,quote:null,record:"",relation:"supports" as const,
    parts:[{ref,heading:"ITEM 1 (2018-05-07): West Shore Parkway",quote:words+" | RESULT: CARRIED",
      record:"ITEM 1 (2018-05-07): West Shore Parkway\n"+words+" | RESULT: CARRIED"}]});
  scopeAs(()=>"formal_action");
  // The independent judge confirms that the permit itself was issued; a
  // carried recommendation is an actual recommendation, not issuance.
  const cases=[make("permit","Setback variance permit issued May 7, 2018.",permit,"motion:968"),
    make("recommendation","Committee recommends consideration of West Shore Parkway setback variance",recommendation,"motion:8891")];
  json.mockReset().mockImplementation(async call=>{
    const input=JSON.parse(call.prompt.split("CASES\n")[1]);
    if(call.schemaName==="property_completion")return {data:{findings:input.cases.map((c:any)=>({
      id:c.id,siteState:"same_site",siteProof:null,decisionState:"established",classification:"completed_events",unsupportedActions:[],events:[{fact:c.claim,
        state:c.id==="permit"?"authorized":"agreed",source:c.sources[0],quote:input.sources.find((s:any)=>s.id===c.sources[0]).passage}],
    }))}};
    return {data:{verdicts:input.map((c:any)=>({id:c.id,verdict:"states",proof:[
      {fact:c.claim,selector:c.passages[0].ref,quote:c.id==="permit"?permit:recommendation,
        effect:c.id==="permit"?"issued":"proposal",instrument:c.id==="permit"?"DVP 17-0017":null,readings:[]},
    ]}))}};
  });
  const incomplete=vi.fn();
  expect(Object.fromEntries(await checkCitations(cases,undefined,incomplete))).toEqual({permit:"states",recommendation:"states"});
  expect(incomplete).not.toHaveBeenCalled();
});

it("retries a transient completion error once but never verifies an aborted or failed second review",async()=>{
  const quote="The land conveyance was recorded on June 29.";
  const q={id:"transfer",claim:quote,property:true,relation:"supports" as const,quote,record:quote};
  for(const kind of ["network","timeout"]){
    const controller=new AbortController();
    let calls=0;
    json.mockReset().mockImplementation(async call=>{
      if(call.schemaName!=="property_completion")return {data:{verdicts:[{id:q.id,verdict:"states",proof:[
        {fact:quote,selector:"quoted_record",quote,effect:"completed_event",instrument:null,readings:[]},
      ]}]}};
      if(++calls===1)throw Object.assign(new Error("transient"),{kind});
      return {data:{findings:[{id:q.id,siteState:"same_site",siteProof:null,decisionState:"established",classification:"completed_events",unsupportedActions:[],
        events:[{fact:quote,state:"completed",source:"e1",quote}]}]}};
    });
    expect((await checkCitations([q],controller.signal)).get(q.id)).toBe("states");
    expect(calls).toBe(2);
    calls=0;
    const incomplete=vi.fn();
    const primary=json.getMockImplementation()!;
    json.mockImplementation(async call=>{
      if(call.schemaName!=="property_completion")return primary(call);
      calls++;controller.abort();throw Object.assign(new Error("aborted"),{kind});
    });
    expect((await checkCitations([q],controller.signal,incomplete)).get(q.id)).toBe("does_not_state");
    expect(calls).toBe(1);
    expect(incomplete).toHaveBeenCalledWith(q.id);
  }
});

it("checks a carried amendment as the amendment itself, not enactment of the proposed main action",async()=>{
  json.mockReset();
  const heading="ITEM 2532 (2025-05-20): E-Comm 911 Contract";
  const words="THAT the motion be amended to include that staff be directed to continue to request that the City be provided an invoice or explanation that includes a detailed breakdown of the charges.";
  const narrative="Council added a direction to keep requesting a detailed breakdown of E-Comm charges.";
  const quote=words+" | RESULT: CARRIED";
  const q={id:"amendment",claim:"Amendment passed · "+narrative,timeline:{badge:"Amendment passed",narrative},
    relation:"supports" as const,property:true,record:"",quote:null,parts:[{ref:"motion:1635",heading,quote,record:heading+"\n"+quote}]};
  json.mockImplementation(async call=>{
    const c=JSON.parse(call.prompt.split("CASES\n")[1]);
    if(call.schemaName==="property_completion")return {data:{findings:[{id:q.id,siteState:"same_site",siteProof:null,decisionState:"established",classification:"not_claimed",unsupportedActions:[],events:[]}]}};
    return {data:{verdicts:[{id:q.id,verdict:"states",proof:[
      {fact:"Amendment passed",selector:"motion:1635",quote:"RESULT: CARRIED",effect:"vote_outcome",instrument:null,readings:[]},
      {fact:narrative,selector:"motion:1635",quote:words,effect:"direction",instrument:null,readings:[]},
    ]}]}};
  });
  expect((await checkCitations([q])).get(q.id)).toBe("states");
});

it("does not turn a generic carried authorization into evidence a contract was executed",async()=>{
  const heading="ITEM 2532 (2025-05-20): E-Comm contract";
  const quote="That Council approve the agreement and authorize the Mayor to sign it. | RESULT: CARRIED";
  const q={id:"contract",claim:"The contract was signed that day.",property:true,quote:null,record:"",relation:"supports" as const,
    parts:[{ref:"motion:1636",heading,quote,record:heading+"\n"+quote}]};
  json.mockReset().mockImplementation(async call=>{
    if(call.schemaName==="property_completion")return {data:{findings:[{id:q.id,siteState:"same_site",siteProof:null,decisionState:"established",classification:"completed_events",unsupportedActions:[],
      events:[{fact:q.claim,state:"authorized",source:"e1",quote}]}]}};
    return {data:{verdicts:[{id:q.id,verdict:"states",proof:[{fact:q.claim,selector:"motion:1636",quote,
      effect:"other_decision",instrument:null,readings:[]}]}]}};
  });
  expect((await checkCitations([q])).get(q.id)).toBe("only_proposes");
});
