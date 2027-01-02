import { fixtureDates, fixtureProofContracts } from "./fixture-date-bindings";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";

/**
 * /properties/2895-west-shore-parkway, as it was on 2027-01-01: a check of the page read its 16 entries once and
 * never compared a statement with the records, then reported "no supporting records were found". The ids are the
 * real ones (property 735; topic 886, Bylaw 1891, items 6206 and 2486; minutes section 11654; topic 1802, DVP17-0017,
 * items 930, 7277 and 1472). The adoption motion is the minutes' own words. Every other text, the meeting ids and
 * the neighbouring lot are made up for the test.
 */
const { json, scope, research, readRecord } = vi.hoisted(() => ({ json: vi.fn(), scope: vi.fn(), research: vi.fn(async (..._args: unknown[]) => null as any), readRecord: vi.fn(async (..._args: unknown[]) => "") }));
vi.mock("../../app/services/ai/index.server", () => ({ getAiClient: () => ({
  json: (call: any) => {
    if(call.schemaName==="property_action_scope")return scope(call);
    // These suites stub site semantics and focus on transport, coverage,
    // vote identity and edit behavior. Real site audit inputs and negative
    // outcomes are tested independently in property-semantic-proof.
    if(call.schemaName==="property_site_audit"){
      const input=JSON.parse(call.prompt.split("CASES\n")[1]);
      return {data:{findings:input.cases.map((c:any)=>({id:c.id,siteState:"same_site",siteProof:mockSiteProof(input,c)}))}};
    }
    return fixtureProofContracts(call,json(call));
  },
}) }));
function scopeAs(kind: (id:string,claim:string) => "formal_action" | "implementation" | null) {
  scope.mockImplementation((call:any) => ({data:{claims:JSON.parse(call.prompt.split("CASES\n")[1]).map(({id,claim}:any)=>{
    const type=kind(id,claim);
    return {id,dates:fixtureDates(claim),actions:type ? [{fact:claim,kind:type}] : []};
  })}}));
}
beforeEach(()=>scopeAs(()=>null));
vi.mock("../../app/services/record-research.server", () => ({ research, readRecord, CHECK_STATEMENT: {} }));
vi.mock("../../app/services/review-learning.server", () => ({
  examplesFor: async () => [], approvedGuidance: async () => ({ rules: [], version: null }), recordExample: async () => {},
}));

import { PropertyTimeline } from "../../app/components/property/property-timeline";
import { setPageRenderer } from "../../app/lib/page-render.server";
import { runCheck } from "../../app/services/page-check.server";
import { claimsAndRecords, notComparedReason, verifyAgainstRecords, verifyInputState, type VerifyState } from "../../app/services/page-verify.server";
import { coverageState } from "../../app/lib/page-review-types";
import { refInContext } from "../../app/services/property-evidence.server";
import { propertyTimeline } from "../../app/services/property-timeline.server";

type Row = Record<string, any>;
const at = (row: Row, path: string): unknown => path === "meta->>hidden" ? row.meta?.hidden ?? null
  : path.split(".").reduce<any>((v, k) => (Array.isArray(v) ? v[0] : v)?.[k], row) ?? null;
const like = (pattern: string) => new RegExp("^" + pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*").replace(/_/g, ".") + "$", "is");

/** A read-only stand-in for the Supabase query builder over in-memory tables. Embedded rows (meetings, documents)
 * are stored on the row; a filter on "documents.category" follows them. */
function fakeSupabase(tables: Record<string, Row[]>, fails?: (table: string, fields: string) => boolean) {
  return {
    from(table: string) {
      let rows = [...(tables[table] || [])];
      let from = 0, to = Infinity, fields = "";
      const failure = () => fails?.(table, fields) ? { message: "read denied" } : null;
      const keep = (f: (r: Row) => boolean) => { rows = rows.filter(f); return q; };
      const q: any = {
        select: (columns: string) => { fields = columns; return q; },
        in: (col: string, vals: unknown[]) => keep((r) => vals.includes(at(r, col))),
        eq: (col: string, val: unknown) => keep((r) => at(r, col) === val),
        neq: (col: string, val: unknown) => keep((r) => at(r, col) !== val),
        is: (col: string, val: unknown) => keep((r) => at(r, col) === val),
        not: (col: string, _op: string, val: unknown) => keep((r) => at(r, col) !== val),
        ilike: (col: string, pattern: string) => keep((r) => like(pattern).test(String(at(r, col) ?? ""))),
        // Plain full-text search: every word of the term, in any order.
        textSearch: (_col: string, term: string) => keep((r) => term.toLowerCase().split(/\s+/).every((word) => `${r.text_content ?? ""} ${r.section_text ?? ""}`.toLowerCase().includes(word))),
        // "a.ilike."%x%",b.in.(1,2)": any of the listed conditions.
        or: (filters: string) => {
          const tests = [...filters.matchAll(/(\w+)\.(ilike|eq|in)\.(?:"([^"]*)"|\(([^)]*)\)|([^,]+))/g)].map((m) => (r: Row) =>
            m[2] === "ilike" ? like(m[3] ?? m[5]).test(String(r[m[1]] ?? ""))
              : m[2] === "in" ? m[4].split(",").includes(String(r[m[1]])) : String(r[m[1]]) === (m[3] ?? m[5]));
          return keep((r) => tests.some((t) => t(r)));
        },
        contains: (col: string, val: Row) => keep((r) => Object.entries(val).every(([k, v]) => (r[col] || {})[k] === v)),
        order: () => q,
        limit: (n: number) => { to = Math.min(to, from + n - 1); return q; },
        range: (a: number, b: number) => { from = a; to = b; return q; },
        maybeSingle: () => Promise.resolve({ data: failure() ? null : rows[0] || null, error: failure() }),
        single: () => Promise.resolve({ data: rows[0] || null, error: null }),
        then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
          Promise.resolve({ data: failure() ? null : rows.slice(from, to + 1), error: failure(), count: rows.length }).then(resolve, reject),
      };
      return q;
    },
  } as any;
}

// ---------- The records ----------

const meetings = {
  march: { id: 601, slug: "2018-03-12-planning", title: "Planning, Zoning and Affordable Housing Committee", meeting_date: "2018-03-12", type: "Committee", municipality_id: 1 },
  april: { id: 612, slug: "2018-04-16-council", title: "Regular Council", meeting_date: "2018-04-16", type: "Regular Council", municipality_id: 1 },
  may: { id: 618, slug: "2018-05-07-council", title: "Regular Council", meeting_date: "2018-05-07", type: "Regular Council", municipality_id: 1 },
  june8: { id: 808, slug: "2020-06-08-council", title: "Regular Council", meeting_date: "2020-06-08", type: "Regular Council", municipality_id: 1 },
  // The same night Council adopted Bylaw 1891 it also met behind closed doors about land: the page shows that row.
  june29: { id: 829, slug: "2020-06-29-council", title: "Regular Council", meeting_date: "2020-06-29", type: "Regular Council", municipality_id: 1,
    closed_session: { sessions: [{ reason_labels: ["the acquisition, disposition or expropriation of land"] }] } },
};
const ADOPTION = "That Council adopt Bylaw 1891.";
const MINUTES_9A = `9. BYLAWS\n\na) BYLAW NO. 1891\n"Road Closure Bylaw No. 1891 (West Shore Parkway), 2020" (ADOPTION)\n\nMOVED BY: COUNCILLOR SZPAK\nSECONDED: COUNCILLOR SEATON\n\n${ADOPTION}\n\nCARRIED.`;
const NEIGHBOUR = `b) BYLAW NO. 1895\n"Road Closure Bylaw No. 1895 (2901 West Shore Parkway), 2020"\n\nMOVED BY: COUNCILLOR SZPAK\nSECONDED: COUNCILLOR SEATON\n\nThat Council adopt Bylaw No. 1895.\n\nCARRIED.`;
const IN_CAMERA = "14. IN CAMERA RESOLUTION\n\nMOVED BY: COUNCILLOR SEATON\nSECONDED: COUNCILLOR WADE\n\nThat Council close the meeting to the public pursuant to section 90(1)(e) of the Community Charter to consider the acquisition, disposition or expropriation of land.\n\nCARRIED.";
const READINGS = "That Council give Bylaw No. 1891 first, second and third readings.";
const PERMIT = "That Council authorize the issuance of Development Variance Permit No. DVP17-0017 for 2895 West Shore Parkway to reduce the interior side lot line setback from 3.0 m to 1.5 m.";
const RECOMMEND = "That the Committee recommend that Council consider issuing Development Variance Permit No. DVP17-0017.";

const matters: Row[] = [
  { id: 886, slug: "road-closure-bylaw-1891", municipality_id: 1, title: "Road Closure Bylaw No. 1891 (West Shore Parkway)", identifier: "Bylaw 1891", status: "Active",
    category: "Roads", first_seen: "2020-06-08", last_seen: "2020-06-29", merged_into: null, bylaw_id: null,
    plain_english_summary: "The City moved to close an unused strip of road beside 2895 West Shore Parkway. Council gave the bylaw three readings.",
    meta: { status_line: "One step from final approval.", timeline_headlines: { "6206": "Council gave the road closure bylaw three readings", "2486": "The road closure bylaw came back for adoption" } } },
  { id: 1802, slug: "dvp17-0017-2895-west-shore-parkway", municipality_id: 1, title: "Development Variance Permit DVP17-0017 - 2895 West Shore Parkway", identifier: "DVP17-0017", status: "Approved",
    category: "Development", first_seen: "2018-03-12", last_seen: "2018-05-07", merged_into: null, bylaw_id: null,
    plain_english_summary: "The owner asked to build closer to the side lot line than the zoning allows.",
    meta: { status_line: "Council approved the setback variance in May 2018.", timeline_headlines: { "1472": "Council approved a smaller side setback" } } },
  // The lot next door and its own bylaw: on the street, never on this page.
  { id: 999, slug: "road-closure-bylaw-1895", municipality_id: 1, title: "Road Closure Bylaw No. 1895 (2901 West Shore Parkway)", identifier: "Bylaw 1895", status: "Adopted",
    first_seen: "2020-06-29", last_seen: "2020-06-29", merged_into: null, bylaw_id: null, plain_english_summary: "Closed a strip of road beside 2901 West Shore Parkway.", meta: {} },
];
const item = (id: number, matter_id: number, meeting: Row, title: string, motions: Row[] = []): Row =>
  ({ id, matter_id, meeting_id: meeting.id, title, plain_english_summary: null, discussion_start_time: null, discussion_end_time: null, meetings: meeting, motions });
const motion = (id: number, agenda_item_id: number, matter_id: number, meeting: Row, text_content: string): Row =>
  ({ id, agenda_item_id, meeting_id: meeting.id, text_content, result: "CARRIED", disposition: null, mover: null, seconder: null, meta: {}, votes: [], meetings: meeting, agenda_items: { matter_id } });
const motions: Row[] = [
  motion(5101, 6206, 886, meetings.june8, READINGS),
  motion(3301, 930, 1802, meetings.march, RECOMMEND),
  motion(3402, 1472, 1802, meetings.may, PERMIT),
];
const agenda_items: Row[] = [
  item(6206, 886, meetings.june8, "BYLAWS a) BYLAW NO. 1891 - Road Closure Bylaw No. 1891 (West Shore Parkway)", [motions[0]]),
  // The adoption night: the item exists, and no motion row was ever filed under it.
  item(2486, 886, meetings.june29, "BYLAWS a) BYLAW NO. 1891 - Road Closure Bylaw No. 1891 (West Shore Parkway) (ADOPTION)"),
  item(930, 1802, meetings.march, "Development Variance Permit DVP17-0017 - 2895 West Shore Parkway", [motions[1]]),
  item(7277, 1802, meetings.april, "Notice of Intent - Development Variance Permit DVP17-0017 - 2895 West Shore Parkway"),
  item(1472, 1802, meetings.may, "Development Variance Permit DVP17-0017 - 2895 West Shore Parkway", [motions[2]]),
  item(6300, 999, meetings.june29, "BYLAWS b) BYLAW NO. 1895 - Road Closure Bylaw No. 1895 (2901 West Shore Parkway)"),
];
const minutes = { id: 4011, meeting_id: 829, category: "Minutes", meetings: meetings.june29 };
const notice = { id: 3300, meeting_id: 612, category: "Minutes", meetings: meetings.april };
const section = (id: number, doc: Row, agenda_item_id: number | null, section_text: string, section_order: number): Row =>
  ({ id, document_id: doc.id, agenda_item_id, section_title: null, section_text, section_order, documents: doc });
const document_sections: Row[] = [
  section(11654, minutes, null, MINUTES_9A, 1),
  section(11655, minutes, null, NEIGHBOUR, 2),
  section(11660, minutes, null, IN_CAMERA, 3),
  section(9410, notice, 7277, "Notice of Intent to issue Development Variance Permit DVP17-0017 for 2895 West Shore Parkway was received.", 1),
];
const tables = (over: Record<string, Row[]> = {}): Record<string, Row[]> => ({
  properties: [
    { id: 735, slug: "2895-west-shore-parkway", address: "2895 West Shore Parkway", civic_number: "2895", street: "West Shore Parkway", hidden: false, municipality_id: 1,
      meta: { summary: "Council gave a road closure bylaw beside this lot three readings in June 2020. Mentioned in council meetings 5 times from 2018 to 2020." } },
    { id: 736, slug: "2901-west-shore-parkway", address: "2901 West Shore Parkway", civic_number: "2901", street: "West Shore Parkway", hidden: false, municipality_id: 1, meta: {} },
    { id: 740, slug: "2899-west-shore-parkway", address: "2899 West Shore Parkway", civic_number: "2899", street: "West Shore Parkway", hidden: false, municipality_id: 1, meta: {} },
  ],
  property_links: [
    { id: 1, property_id: 735, matter_id: 886, agenda_item_id: null, hidden: false },
    { id: 2, property_id: 735, matter_id: 1802, agenda_item_id: null, hidden: false },
    ...[6206, 2486, 930, 7277, 1472].map((id, i) => ({ id: 3 + i, property_id: 735, matter_id: null, agenda_item_id: id, hidden: false })),
    { id: 20, property_id: 736, matter_id: 999, agenda_item_id: null, hidden: false },
  ],
  matters, agenda_items, motions, document_sections, documents: [minutes, notice], extracted_documents: [],
  ...over,
});

/** The address page as a visitor gets it: the real timeline component over the real timeline builder, and the
 * topic cards as routes/property-detail.tsx marks them up. */
async function renderAddress(db: any, slug = "2895-west-shore-parkway") {
  const { data: property } = await db.from("properties").select("*").eq("slug", slug).maybeSingle();
  const { data: links } = await db.from("property_links").select("*").eq("property_id", property.id);
  const shown = matters.filter((m) => links.some((l: Row) => l.matter_id === m.id));
  const entries = await propertyTimeline(db, property, shown, []);
  const timeline = renderToStaticMarkup(h(MemoryRouter, null, h(PropertyTimeline, { entries })));
  const cards = shown.map((m) => `<li id="timeline-matter-${m.id}" data-review-entry="matter-${m.id}"><a><p><span>${m.first_seen} – ${m.last_seen}</span><span>· ${m.category}</span><span>${m.status}</span></p>` +
    `<p>${m.title}</p><p>${m.plain_english_summary.split(". ")[0].replace(/\.?$/, ".")}</p><p>${m.meta.status_line}</p></a></li>`).join("");
  return `<html><head><title>${property.address} | Open Langford</title></head><body><main><h1>${property.address}</h1><p>${property.meta.summary || ""}</p>` +
    `<section>${timeline}</section><section><h2>Topics at this address</h2><ol>${cards}</ol></section></main></body></html>`;
}

const verifyCalls = () => json.mock.calls.map((c) => c[0]).filter((c) => c.schemaName === "page_verify");
/** The model calls a check makes, answered by what each is asked: the reader finds nothing, the blind citation check
 * accepts whatever the quote gate let through, and the verifier answers as the test says. */
// Scripted semantic fixtures choose a case-local exact primary passage
// for the new independent site proof. Strict site behavior is exercised
// independently in property-semantic-proof.test.ts.
function mockSiteProof(input:Row,c:Row) {
  const source=input.sources.find((s:Row)=>s.id===c.sources[0]);
  return {source:source.id,quote:source.passage,basis:"same_file",explanation:"The fixture is about this specific linked property."};
}
function answer(verdicts: (prompt: string) => Row[]) {
  json.mockReset().mockImplementation(async (call: Row) => {
    if (call.schemaName === "page_check") return { model: "test", data: { summary: "One address, two proposals.", page_issue: null, flags: [] } };
    if (call.schemaName === "page_verify") return { model: "test", data: { verdicts: verdicts(call.prompt) } };
    if (call.schemaName === "citation_entailment") {
      const cases = JSON.parse(call.prompt.slice(call.prompt.indexOf("CASES\n") + 6)) as Row[];
      return { model: "test", data: { verdicts: cases.map((c) => ({
        id: c.id, verdict: "states", proof: c.requireProof ? [{
          fact: c.timeline?.narrative ?? c.claim, selector: c.passages?.[0]?.selector ?? c.passages?.[0]?.ref ?? "quoted_record",
          quote: c.passages?.[0]?.passage ?? c.passage, effect: "recorded_fact", instrument: null, readings: [],
        }, ...(!c.timeline ? [] : (() => {
          const outcome = c.timeline.badge === "Defeated" ? /DEFEATED|NOT CARRIED/ : /CARRIED|PASSED|TABLED/;
          const sources = c.passages ?? [{ref:"quoted_record",passage:c.passage}];
          const source = sources.find((p:Row)=>outcome.test(p.passage));
          return source ? [{fact:c.timeline.badge,selector:source.selector??source.ref,quote:source.passage.match(outcome)[0],
            effect:"vote_outcome",instrument:null,readings:[]}] : [];
        })())] : [],
      })) } };
    }
    if (call.schemaName === "property_relation_audit") {
      const cases=JSON.parse(call.prompt.split("CASES\n")[1]);
      return {data:{findings:cases.map((c:Row)=>({id:c.id,verdict:"states",
        assertion:ADOPTION,quote:ADOPTION,removalOnly:false}))}};
    }
    if (call.schemaName === "property_completion") {
      const input = JSON.parse(call.prompt.split("CASES\n")[1]);
      return {model:"test",data:{findings:input.cases.map((c:Row)=>({id:c.id,siteState:"same_site",siteProof:mockSiteProof(input,c),decisionState:"established",classification:"not_claimed",unsupportedActions:[],events:[]}))}};
    }
    throw new Error("unexpected model call " + call.schemaName);
  });
}
const statementIds = (prompt: string) => [...prompt.slice(prompt.indexOf("\nSTATEMENTS\n"), prompt.indexOf("\nRECORDS\n")).matchAll(/^\[([^\]]+)\]/gm)].map((m) => m[1]);
/** Every statement backed from its own context, except the one the test overrides. */
const honest = (override: Record<string, Row> = {}) => (prompt: string) => statementIds(prompt).map((id) => override[id] ? { id, ...override[id] } : {
  id, verdict: "supported", reason: "The record says so.", fix: null,
  source: /^(matter-1802|step-1472)/.test(id) ? PERMIT : id === "step-930" ? RECOMMEND : id === "step-7277" ? "Notice of Intent to issue Development Variance Permit DVP17-0017" : id === "step-2486" ? ADOPTION : READINGS,
});
const PATH = "/properties/2895-west-shore-parkway";

beforeEach(() => { research.mockReset().mockResolvedValue({ verdict: "not_found", quote: null, ref: null, explanation: "No support found." }); readRecord.mockReset().mockResolvedValue(""); });

describe("checking an address page against its records", () => {
  it("compares the page's statements with the records: the check used to read the page and stop", async () => {
    const db = fakeSupabase(tables());
    const html = await renderAddress(db);
    setPageRenderer(async () => new Response(html));
    answer(honest({ "matter-886-stands": { verdict: "contradicted", source: ADOPTION, reason: "The minutes record the adoption.", fix: "Rewrite the status to say Council adopted Bylaw 1891 on June 29, 2020." } }));
    research.mockResolvedValue({ verdict: "contradicted", quote: ADOPTION, ref: "section:11654", explanation: "Council adopted Bylaw 1891 on June 29, 2020." });
    readRecord.mockImplementation(async (_db, ref) => ref === "section:11654" ? `RECORD section:11654 (2020-06-29, Regular Council minutes)\n${MINUTES_9A}` : "");

    const result = await runCheck(db, "https://openlangford.test", PATH);

    // The page really is the two proposals, the closed-doors row and the five steps.
    const keys = result.page.entries.map((e) => e.key);
    expect(keys).toEqual(expect.arrayContaining(["step-6206", "step-2486", "step-930", "step-7277", "step-1472", "closed-829", "matter-886", "matter-1802"]));
    // The verifier ran, once, on this page's statements.
    expect(verifyCalls()).toHaveLength(1);
    const prompt: string = verifyCalls()[0].prompt;
    expect(statementIds(prompt)).toEqual(["lead-0", "matter-886-badge", "matter-886-summary", "matter-886-stands", "matter-1802-badge", "matter-1802-summary", "matter-1802-stands",
      ...keys.filter((k) => k.startsWith("step-"))]);
    expect(prompt).toContain("[matter-886-stands] (about CONTEXT matter-886) Where the page says the topic \"Road Closure Bylaw No. 1891 (West Shore Parkway)\" stands: One step from final approval.");
    expect(prompt).toContain("[step-1472] (about CONTEXT matter-1802) Timeline row for item 1472");
    // The adoption has no motion row. It reaches the closure bylaw's context from the unattached minutes, by rule.
    expect(prompt).toContain(`RECORD section:11654 (2020-06-29; DECISION on Bylaw 1891, read by rule: adopted; CARRIED; not filed under this topic's own items): "${ADOPTION}"`);
    expect(prompt).toContain(`RECORD motion:5101 (2020-06-08; DECISION on Bylaw 1891, read by rule: reading first second third; CARRIED): "${READINGS}"`);
    // The committee's recommendation stays a proposal; the permit's own decision is the Council motion.
    expect(prompt).toContain("RECORD motion:3301 (2018-03-12; PROPOSAL ONLY, not the step it proposes on DVP 17-0017, read by rule: proposed; CARRIED)");
    expect(prompt).toContain("RECORD motion:3402 (2018-05-07; DECISION on DVP 17-0017, read by rule: issued; CARRIED)");
    // One flag, on the closure bylaw's card, citing the minutes. The permit's statements stand.
    expect(result.flags).toHaveLength(1);
    expect(result.flags[0]).toMatchObject({ key: "matter-886", problem: "unsupported", excerpt: expect.stringContaining("One step from final approval."),
      research: { verdict: "contradicted", ref: "section:11654", quote: ADOPTION, verified: true } });
    expect(result.coverage).toBeNull();
  });

  it("still flags the stale status when the follow-up search finds nothing: the verifier's own citation of the carried vote is kept", async () => {
    const db = fakeSupabase(tables());
    setPageRenderer(async () => new Response(await renderAddress(db)));
    answer(honest({ "matter-886-stands": { verdict: "contradicted", source: ADOPTION, reason: "The minutes record the adoption.", fix: "Rewrite the status to say Council adopted Bylaw 1891 on June 29, 2020." } }));
    // The search comes back empty (the default here), and no record is read on its account.
    const result = await runCheck(db, "https://openlangford.test", PATH);
    expect(research).toHaveBeenCalled();
    expect(readRecord).not.toHaveBeenCalled();
    // The rule-read line carries the result beside the words, so the exact motion is a decision by rule.
    expect(result.flags).toHaveLength(1);
    expect(result.flags[0]).toMatchObject({ key: "matter-886", research: { verdict: "contradicted", ref: "section:11654", quote: ADOPTION, verified: true } });
    // The permit's statements are untouched, and the same citation offered against them is not the permit's record.
    answer(honest({ "matter-1802-stands": { verdict: "contradicted", source: ADOPTION, reason: "Adopted.", fix: "Say the bylaw was adopted." } }));
    expect((await runCheck(db, "https://openlangford.test", PATH)).flags).toEqual([]);
  });

  it("keeps the two proposals apart and leaves out the lot next door and the closed meeting", async () => {
    const db = fakeSupabase(tables());
    const input = (await claimsAndRecords(db, PATH))!;
    expect([...input.contexts!.keys()]).toEqual(["matter-886", "matter-1802"]);
    const closure = input.contexts!.get("matter-886")!, permit = input.contexts!.get("matter-1802")!;
    expect(closure).toContain("ITEM 6206 (2020-06-08)");
    expect(closure).toContain("ITEM 2486 (2020-06-29)");
    expect(closure).toContain(`MINUTES OR REPORT TEXT FROM THIS MEETING (section:11654; may concern other items)`);
    expect(closure).not.toMatch(/DVP|setback/);
    expect(permit).toContain(`MOTION: ${PERMIT} | RESULT: CARRIED`);
    expect(permit).not.toMatch(/1891|Road Closure/);
    // Same street, same minutes, same night: none of it is this address's record.
    expect(input.records).not.toMatch(/1895|2901 West Shore|close the meeting to the public|expropriation/);
    // Nothing says the land was sold, and the verifier is told an adoption doesn't show it.
    expect(input.records).not.toMatch(/\bsold\b|\bsale\b/i);
    answer(honest());
    await verifyAgainstRecords(db, PATH);
    expect(verifyCalls()[0].prompt).toContain("does not show land was sold, transferred,\nsubdivided or built on");
  });

  it("does not let one proposal's record, a neighbour's or a closed meeting's prove a statement about another", async () => {
    const db = fakeSupabase(tables());
    setPageRenderer(async () => new Response(await renderAddress(db)));
    // The verifier backs the permit's row with the closure bylaw's adoption, then a search cites three records that
    // are not the permit's: the closure bylaw's minutes, the neighbour's bylaw and the in-camera resolution.
    answer(honest({ "step-1472": { verdict: "supported", source: ADOPTION, reason: "Adopted.", fix: null } }));
    research.mockResolvedValue({ verdict: "contradicted", quote: ADOPTION, ref: "section:11654; section:11655; section:11660", explanation: "The bylaw was adopted." });
    readRecord.mockImplementation(async (_db, ref) => `RECORD ${ref}\n${MINUTES_9A}`);
    const result = await runCheck(db, "https://openlangford.test", PATH);
    expect(readRecord).not.toHaveBeenCalled();
    expect(result.flags).toEqual([]);
    const claims = statementIds(verifyCalls()[0].prompt).length;
    expect(result.coverage).toContain(`Coverage notes (1): ${claims-1} of ${claims} claims verified. Couldn’t verify: “`);
  });

  it("holds the page's lead to this address's records too", async () => {
    const db = fakeSupabase(tables());
    setPageRenderer(async () => new Response(await renderAddress(db)));
    // A search backs a doubted lead with the neighbour's bylaw: not this address's record, so no flag comes of it.
    answer(honest({ "lead-0": { verdict: "contradicted", source: "That Council adopt Bylaw No. 1895.", reason: "Adopted.", fix: "Say the bylaw was adopted." } }));
    research.mockResolvedValue({ verdict: "contradicted", quote: "That Council adopt Bylaw No. 1895.", ref: "section:11655", explanation: "The neighbouring bylaw was adopted." });
    const result = await runCheck(db, "https://openlangford.test", PATH);
    expect(readRecord).not.toHaveBeenCalled();
    expect(result.flags).toEqual([]);
    expect(result.coverage).toContain("Couldn’t verify: “Council gave a road closure bylaw beside this lot three readings in June 2020.”");
  });

  it("gives a meeting item linked straight to the address a context of its own", async () => {
    const t = tables();
    t.agenda_items = [...t.agenda_items, item(5000, null as any, meetings.may, "Monthly Accounts Payable - April 2018")];
    t.motions = [...t.motions, { ...motion(3500, 5000, 0, meetings.may, "That Council receive the accounts payable report, including survey costs for 2895 West Shore Parkway."), agenda_items: { matter_id: null } }];
    t.property_links = [...t.property_links, { id: 30, property_id: 735, matter_id: null, agenda_item_id: 5000, hidden: false }];
    const input = (await claimsAndRecords(fakeSupabase(t), PATH, [{ key: "item-5000", text: "Discussed · Monthly Accounts Payable - April 2018" }, { key: "item-6206", text: "not a mention: a step of a topic" }]))!;
    // The five items that are steps of the two topics stay in their topics; only the stray item stands alone.
    expect([...input.contexts!.keys()]).toEqual(["matter-886", "matter-1802", "item-5000"]);
    expect(input.contexts!.get("item-5000")).toContain("ITEM 5000 (2018-05-07): Monthly Accounts Payable - April 2018");
    expect(input.contexts!.get("matter-1802")).not.toContain("accounts payable");
    expect(input.claims.filter((c) => c.key?.startsWith("item-"))).toEqual([
      { id: "item-5000", key: "item-5000", context: "item-5000", subject: expect.stringContaining("ITEM 5000 (2018-05-07)"),
        text: "Timeline row for meeting item 5000: Discussed · Monthly Accounts Payable - April 2018" }]);
    expect(input.incomplete).toEqual([]);
  });

  // 988 McCallum Road, from the review of #143: topic 436 groups two permits. Item 3104 (motion 2013, 2023-11-20) issued
  // TUP20-0006; item 13767 (motion 9620, 2026-12-08) only gave notice of TUP26-0007. The ids are real, the wording and
  // the property id are made up. Both motions are the topic's own records, so the context alone cannot tell them apart.
  describe("two permits in one topic", () => {
    const nov = { id: 920, slug: "2023-11-20-council", title: "Regular Council", meeting_date: "2023-11-20", type: "Regular Council", municipality_id: 1 };
    const dec = { id: 1480, slug: "2026-12-08-council", title: "Regular Council", meeting_date: "2026-12-08", type: "Regular Council", municipality_id: 1 };
    const ISSUED = "That Council issue Temporary Use Permit No. TUP20-0006 for 988 McCallum Road for a period of three years.";
    const NOTICE = "That Council direct staff to provide notice that Council will consider issuing Temporary Use Permit No. TUP26-0007 for 988 McCallum Road.";
    const issue = motion(2013, 3104, 436, nov, ISSUED), notice = motion(9620, 13767, 436, dec, NOTICE);
    const mccallum = () => {
      const t = tables();
      t.properties = [...t.properties, { id: 2100, slug: "988-mccallum-road", address: "988 McCallum Road", civic_number: "988", street: "McCallum Road", hidden: false, municipality_id: 1, meta: {} }];
      t.matters = [...t.matters, { id: 436, slug: "temporary-use-permits-988-mccallum-road", municipality_id: 1, title: "Temporary Use Permits - 988 McCallum Road", identifier: "TUP20-0006; TUP26-0007",
        status: "Active", first_seen: "2023-11-20", last_seen: "2026-12-08", merged_into: null, bylaw_id: null, plain_english_summary: "A storage yard at 988 McCallum Road runs on temporary permits.", meta: {} }];
      t.agenda_items = [...t.agenda_items, item(3104, 436, nov, "Temporary Use Permit - 988 McCallum Road", [issue]), item(13767, 436, dec, "Notice of Intent - Temporary Use Permit - 988 McCallum Road", [notice])];
      t.motions = [...t.motions, issue, notice];
      t.property_links = [...t.property_links, { id: 40, property_id: 2100, matter_id: 436, agenda_item_id: null, hidden: false }];
      return fakeSupabase(t);
    };
    const MCCALLUM = "/properties/988-mccallum-road";
    // The rows as the page shows them: the 2026 row names its permit, the 2023 row does not.
    const rows = [{ key: "step-13767", text: "Dec 8, 2026 · Council issued permit TUP26-0007 for three years" }, { key: "step-3104", text: "Nov 20, 2023 · Council issued a three-year permit" }];
    const citationCases = () => json.mock.calls.map((c) => c[0]).filter((c) => c.schemaName === "citation_entailment")
      .flatMap((c) => JSON.parse(c.prompt.slice(c.prompt.indexOf("CASES\n") + 6)) as { id: string }[]).map((c) => c.id);
    const verdict = (id: string, source: string) => ({ id, verdict: "supported", reason: "The record says so.", fix: null, source });

    it("does not prove the 2026 notice row with the 2020 permit's issuance, in the first quote or after a search", async () => {
      const db = mccallum();
      const input = (await claimsAndRecords(db, MCCALLUM, rows))!;
      // Both motions are in the one context, and the context check accepts both: it is not the guard.
      expect([...input.contexts!.keys()]).toEqual(["matter-436"]);
      for (const ref of ["motion:2013", "motion:9620"]) expect(refInContext(ref, input.contexts!.get("matter-436")!)).toBe(true);
      expect(input.claims.find((c) => c.id === "step-13767")?.subject).toBe("Dec 8, 2026 · Council issued permit TUP26-0007 for three years");
      // The 2023 row names no permit, so its own item's title and motion say which one it means.
      expect(input.claims.find((c) => c.id === "step-3104")?.subject).toContain("TUP20-0006");

      // First quote: the verifier backs both rows with the 2023 issuance.
      answer(() => [verdict("step-13767", ISSUED), verdict("step-3104", ISSUED)]);
      // The search then cites the same motion for the 2026 row, once as support and once as a contradiction.
      research.mockResolvedValue({ verdict: "supported", quote: ISSUED, ref: "motion:2013", explanation: "Council issued the permit." });
      readRecord.mockImplementation(async (_db, ref) => `RECORD ${ref} (2023-11-20, Regular Council)\n${ISSUED} | RESULT: CARRIED`);
      const coverage = { warning: null as string | null, state: undefined as VerifyState | undefined };
      expect(await verifyAgainstRecords(db, MCCALLUM, rows, coverage)).toEqual([]);
      // Only the 2023 row's own proof ever reached the blind check; the 2026 row was refused by rule both times.
      expect(citationCases()).toEqual(["step-3104"]);
      expect(readRecord).toHaveBeenCalledWith(db, "motion:2013", expect.any(Function));
      expect(coverage.warning).toContain("1 of 2 claims verified. Couldn’t verify: “Dec 8, 2026 · Council issued permit TUP26-0007 for three years”");

      answer(() => [verdict("step-13767", ISSUED), verdict("step-3104", ISSUED)]);
      research.mockResolvedValue({ verdict: "contradicted", quote: ISSUED, ref: "motion:2013", explanation: "The permit was issued in 2023." });
      expect(await verifyAgainstRecords(db, MCCALLUM, rows, coverage)).toEqual([]);
      expect(citationCases()).toEqual(["step-3104"]);
    });

    it("still proves each row from its own permit's motion", async () => {
      const db = mccallum();
      answer(() => [verdict("step-13767", NOTICE), verdict("step-3104", ISSUED)]);
      const coverage = { warning: null as string | null, state: undefined as VerifyState | undefined };
      expect(await verifyAgainstRecords(db, MCCALLUM, rows, coverage)).toEqual([]);
      expect(citationCases()).toEqual(["step-13767", "step-3104"]);
      expect(coverage.warning).toBeNull();
      expect(research).not.toHaveBeenCalled();
    });
  });

  it("keeps a later adoption of the same bylaw provable from unattached minutes (section 11654)", async () => {
    const db = fakeSupabase(tables());
    setPageRenderer(async () => new Response(await renderAddress(db)));
    answer(honest());
    const result = await runCheck(db, "https://openlangford.test", PATH);
    const cases = json.mock.calls.map((c) => c[0]).filter((c) => c.schemaName === "citation_entailment")
      .flatMap((c) => JSON.parse(c.prompt.slice(c.prompt.indexOf("CASES\n") + 6)) as { id: string; passage: string }[]);
    // The adoption row is proved by the minutes' own motion, and every other row by its own record: none refused by rule.
    expect(cases.find((c) => c.id === "step-2486")?.passage.replace(/\s+/g," ").trim()).toBe(ADOPTION + " CARRIED.");
    expect(cases.map((c) => c.id)).toEqual(statementIds(verifyCalls()[0].prompt));
    expect(result.flags).toEqual([]);
    expect(result.coverage).toBeNull();
  });

  it("knows which records are a context's own", () => {
    const context = `ITEM 6206 (2020-06-08): BYLAWS\n  MOTION: x | RESULT: CARRIED | MOTION ID: 5101\nRECORD section:11654 (2020-06-29; DECISION): "y"\nSOURCE source:31 (City publication)`;
    for (const ref of ["item:6206", "motion:5101", "section:11654", "source:31"]) expect(refInContext(ref, context)).toBe(true);
    for (const ref of ["item:620", "motion:510", "section:1165", "section:116540", "bylaw:4", "transcript:829:12.5", "section:"]) expect(refInContext(ref, context)).toBe(false);
  });
});

describe("why nothing was compared", () => {
  const run = async (path: string, db: any, page?: any) => {
    const coverage = { warning: null as string | null, state: undefined as VerifyState | undefined };
    answer(honest());
    const flags = await verifyAgainstRecords(db, path, page, coverage);
    return { ...coverage, flags, verified: verifyCalls().length };
  };

  it("says a page kind has no record check, instead of saying no records were found", async () => {
    expect(await run("/bylaws/1891", fakeSupabase(tables()))).toEqual({ state: "unsupported_type", flags: [], verified: 0,
      warning: "Couldn’t verify this page: the record check doesn’t cover this kind of page, so none of its statements were compared with the records." });
  });

  it("says an address that doesn't exist wasn't found", async () => {
    expect(await run("/properties/1-nowhere-road", fakeSupabase(tables()))).toMatchObject({ state: "not_found", verified: 0,
      warning: "Couldn’t verify this address: it wasn’t found in the database, so there was nothing to compare." });
  });

  it("says an address with nothing linked to it has no records", async () => {
    expect(await run("/properties/2899-west-shore-parkway", fakeSupabase(tables()))).toMatchObject({ state: "no_records", verified: 0,
      warning: "Couldn’t verify this address: no supporting records were found for its statements." });
  });

  it("says a page that shows nothing testable has no statements, though its records were found", async () => {
    const bare = tables();
    bare.properties[0] = { ...bare.properties[0], meta: {} };
    expect(await run(PATH, fakeSupabase(bare), [])).toMatchObject({ state: "no_claims", verified: 0,
      warning: "Couldn’t verify this address: its records were found, but the page makes no statements they can be compared with." });
  });

  it("compares what it can and reports the gap when a row on the page has no records behind it", async () => {
    // The notice of intent loses its minutes text: the row is still on the page, with nothing to check it against.
    const db = fakeSupabase(tables({ document_sections: document_sections.filter((s) => s.id !== 9410) }));
    setPageRenderer(async () => new Response(await renderAddress(db)));
    const result = await (async () => { answer(honest()); return runCheck(db, "https://openlangford.test", PATH); })();
    expect(verifyCalls()).toHaveLength(1);
    expect(statementIds(verifyCalls()[0].prompt)).not.toContain("step-7277");
    expect(result.flags).toEqual([]);
    expect(result.coverage).toMatch(/^Coverage incomplete: Not every record could be read: 1 row on the page has no minutes, motions or reports behind it\. Checked \d+ of \d+ submitted claims\.$/);
  });

  it("shows each of them in the review bar as unverified or incomplete, never as checked", () => {
    const shown = (issue: string) => coverageState({ ai_checked_at: "2027-01-01T00:00:00Z", ai_page_issue: issue });
    for (const state of ["unsupported_type", "not_found", "no_records", "no_claims"] as const) expect(shown(notComparedReason(PATH, state)!)).toBe("unverified");
    expect(shown("Coverage incomplete: Not every record could be read: 1 row on the page has no minutes, motions or reports behind it.")).toBe("incomplete");
    expect(notComparedReason(PATH, "incomplete")).toBeNull();
    expect(notComparedReason(PATH, "compared")).toBeNull();
    expect(verifyInputState("/people/someone", null)).toBe("unsupported_type");
    expect(verifyInputState(PATH, { claims: [{ id: "a", key: null, text: "x" }], records: "r", incomplete: ["a gap"] })).toBe("incomplete");
    expect(verifyInputState(PATH, { claims: [{ id: "a", key: null, text: "x" }], records: "r", incomplete: [] })).toBe("compared");
  });

  it("keeps the old wording for a topic with no records", async () => {
    const db = fakeSupabase({ matters: [{ id: 5, slug: "empty", title: "Empty", identifier: null, plain_english_summary: "Something happened.", meta: {} }] });
    expect(await run("/matters/empty", db)).toMatchObject({ state: "no_records", warning: "Couldn’t verify this topic: no supporting records were found for its statements." });
  });
});

describe("selecting exact primary passages for a property", () => {
  it("blindly checks the complete motion and adoption together, not an invented splice, but keeps an unsupported sale visible", async () => {
    const t = tables();
    t.properties[0].meta.summary = "Council gave Bylaw 1891 three readings and then adopted it. In 2020, Council sold 33 m² of closed road here for $25,000.";
    const db = fakeSupabase(t);
    setPageRenderer(async () => new Response(await renderAddress(db)));
    answer(honest({
      "lead-0": {verdict: "supported", citations: ["motion:5101", "section:11654/1"], source: null},
      "lead-1": {verdict: "cannot_check", citations: [], source: null},
    }));
    const result = await runCheck(db, "https://openlangford.test", PATH);
    const prompt = verifyCalls()[0].prompt;
    expect(prompt).toContain("[cite motion:5101]");
    expect(prompt).toContain("[cite section:11654/1]");
    const blind = json.mock.calls.map(c => c[0]).find(c => c.schemaName === "citation_entailment").prompt;
    const lead = JSON.parse(blind.split("CASES\n")[1]).find((c: Row) => c.id === "lead-0");
    expect(lead.passages[0]).toMatchObject({ref:"motion:5101", heading:expect.stringContaining("2020-06-08"),
      passage:expect.stringContaining(READINGS + " | RESULT: CARRIED")});
    expect(lead.passages[1]).toMatchObject({ref:"section:11654", heading:expect.stringContaining("2020-06-29"),
      passage:expect.stringContaining(ADOPTION + "\n\nCARRIED")});
    expect(research).toHaveBeenCalledTimes(1);
    expect(research.mock.calls[0][2]).toContain("[cite section:11654/1]");
    const n = statementIds(prompt).length;
    expect(result.coverage).toBe(`Coverage notes (1): ${n-1} of ${n} claims verified. Couldn’t verify: “In 2020, Council sold 33 m² of closed road here for $25,000.”`);
    expect(result.flags).toEqual([]);
  });

  it("refuses cross-proposal or unknown IDs even with valid support, including in follow-up research", async () => {
    const db = fakeSupabase(tables());
    setPageRenderer(async () => new Response(await renderAddress(db)));
    answer(honest({ "step-1472": { verdict:"supported", citations:["motion:3402","motion:5101"], source: PERMIT } }));
    research.mockResolvedValue({verdict:"supported", ref:"cite motion:3402 section:12345/1", quote:PERMIT});
    const result = await runCheck(db, "https://openlangford.test", PATH);
    expect(research).toHaveBeenCalledTimes(1);
    expect(result.coverage).toContain("Couldn’t verify:");
    expect(result.flags).toEqual([]);
    research.mockResolvedValue({verdict:"supported", ref:"cite motion:3402", quote:null});
    const retried = await runCheck(db, "https://openlangford.test", PATH);
    expect(retried.coverage).toBeNull();
  });
});

it.each([
  { citations: ["motion:5101", "section:11654/1"], ref: null },
  { ref: "motion:5101, section:11654/1" },
  { ref: "[cite motion:5101] [cite section:11654/1]" },
  { citations:["section:11654/1"], ref:"motion:5101" },
  { citations:["motion:5101", "section:11654/1"], ref:"section:11654" },
])("checks all follow-up passage IDs, even without a cite prefix: %o", async (selected) => {
  const t = tables();
  t.properties[0].meta.summary = "Council gave Bylaw 1891 three readings and then adopted it.";
  const db = fakeSupabase(t);
  setPageRenderer(async () => new Response(await renderAddress(db)));
  answer(honest({"lead-0": {verdict:"cannot_check", citations:[], source:null}}));
  research.mockResolvedValue({verdict:"supported", quote:null, ...selected, explanation:"Not evidence: cite section:11655/1"});
  const result = await runCheck(db, "https://openlangford.test", PATH);
  const blind = json.mock.calls.map(c => c[0]).filter(c => c.schemaName === "citation_entailment").at(-1).prompt;
  const cases = JSON.parse(blind.split("CASES\n")[1]);
  expect(cases[0].passages.map((p: Row) => p.ref).sort()).toEqual(["motion:5101", "section:11654"]);
  expect(result.coverage).toBeNull();
});

it("a lead can cite one identical loose minutes passage shared by two real contexts, not the agenda item that matched it", async () => {
  const t = tables();
  t.properties[0].meta.summary = "Council gave Bylaw 1891 three readings and then adopted it.";
  t.agenda_items.push(item(7299, null as any, meetings.june29, "Another item referencing Bylaw No. 1891"));
  t.property_links.push({id:9999,property_id:735,agenda_item_id:7299,matter_id:null,hidden:false});
  const db = fakeSupabase(t);
  setPageRenderer(async () => new Response(await renderAddress(db)));
  answer(honest({"lead-0": {verdict:"supported",citations:["[cite motion:5101]","section:11654/1"],source:null}}));
  const result = await runCheck(db, "https://openlangford.test", PATH);
  const prompt = verifyCalls()[0].prompt;
  expect(prompt.split("[cite section:11654/1]").length - 1).toBe(2);
  const candidates = json.mock.calls.filter(c=>c[0].schemaName==="citation_entailment").flatMap(c=>JSON.parse(c[0].prompt.split("CASES\n")[1]));
  const selected = candidates.find((q:Row)=>q.id==="lead-0");
  expect(selected.passages[1]).toMatchObject({ selector:"section:11654/1", heading:expect.stringContaining("Unattached minutes") });
  expect(selected.passages[1].heading).not.toContain("BYLAW NO. 1891");
  expect(result.coverage || "").not.toContain("Council gave Bylaw 1891 three readings and then adopted it.");
});

it("distinguishes an interrupted follow-up from one never started", async () => {
  const t = tables();
  const sentences = Array.from({length: 14}, (_,i)=>`Claim number ${i} is not proven.`);
  t.properties[0].meta.summary=sentences.join(" ");
  const db=fakeSupabase(t);
  setPageRenderer(async()=>new Response(await renderAddress(db)));
  answer(honest(Object.fromEntries(sentences.map((_,i)=>[`lead-${i}`,{verdict:"cannot_check",citations:[],source:null}]))));
  const clock = vi.spyOn(Date,"now");
  let now = 0;
  clock.mockImplementation(()=>now);
  research.mockImplementation(async (..._args: any[]) => {
    await Promise.resolve();
    now+=60_001;
    return {verdict:"not_found",quote:null,ref:null,explanation:"Never use guesses."};
  });
  try {
    const result = await runCheck(db, "https://openlangford.test", PATH);
    expect(result.coverage).toMatch(/^Coverage incomplete: /);
    expect(result.coverage).toContain("The research time limit left 10 without a follow-up.");
    expect(result.coverage).toContain("The research time limit interrupted 4 follow-up searches before a finding.");
  } finally { clock.mockRestore(); }
});

describe("completed property checks vs gaps in execution", () => {
  const missing = { verdict: "cannot_check", citations: [], source: null };
  const check = async (db = fakeSupabase(tables())) => {
    setPageRenderer(async () => new Response(await renderAddress(db)));
    return runCheck(db, "https://openlangford.test", PATH);
  };

  it.each([
    ["matters", "title, identifier, bylaw_id", "linked bylaws couldn't be read"],
    ["bylaws", "id, bylaw_number, title, full_text", "linked bylaws couldn't be read"],
    ["source_links", "source_id, sources!inner", "the address's linked sources couldn't be read"],
    ["source_links", "matter_id, sources!inner", "the linked topics' sources couldn't be read"],
  ])("reports failed primary evidence read of %s (%s)", async (table, fields, message) => {
    const db = fakeSupabase(tables(), (t, f) => t === table && f.startsWith(fields));
    answer(honest());
    const result = await check(db);
    expect(result.coverage).toMatch(/^Coverage incomplete: Not every record could be read/);
    expect(result.coverage).toContain(message);
  });

  it.each(["all proved", "other note", "final note", "unresolved", "final failure", "unresolved selector"])("recognizes recovery of the initial citation judge for one claim: %s", async scenario => {
    answer(honest(scenario === "other note" ? { "lead-0": missing } : {}));
    const original = json.getMockImplementation()!;
    let gate = 0;
    json.mockImplementation(async (call: Row) => {
      const reply = await original(call);
      if (call.schemaName === "citation_entailment" && (++gate === 1 || scenario === "final failure")) {
        reply.data.verdicts = reply.data.verdicts.filter((v: Row) => v.id !== "step-6206");
      } else if (call.schemaName === "citation_entailment" && scenario==="final note") {
        const v=reply.data.verdicts.find((v:Row)=>v.id==="step-6206");
        if(v)Object.assign(v,{verdict:"does_not_state",proof:[]});
      }
      return reply;
    });
    research.mockImplementation(async (...args) => {
      if (scenario !== "unresolved" && (args[1] as string).includes("Council gave the road closure bylaw three readings")) {
        return { verdict: "supported", citations: [scenario==="unresolved selector"?"motion:99999":"motion:5101"], explanation: "Reading granted." };
      }
      return { verdict: "not_found", quote: null, ref: null, explanation: "No support." };
    });
    const result = await check();
    expect(result.flags).toEqual([]);
    if (scenario === "all proved") expect(result.coverage).toBeNull();
    else expect(result.coverage).toMatch(["other note","final note"].includes(scenario) ? /^Coverage notes \(1\):/ : /^Coverage incomplete: Independent citation verification did not finish/);
  });

  it("counts unresolved claims separately from an open contradiction", async () => {
    answer(honest({ "lead-0": missing, "step-6206": missing, "matter-886-stands":
      { verdict: "contradicted", source: ADOPTION, reason: "Adopted in June.", fix: null } }));
    const result = await check();
    expect(result.flags).toHaveLength(1);
    expect(result.flags[0].research?.verified).toBe(true);
    expect(result.coverage).toMatch(/^Coverage notes \(2\): .*1 contradicted by the records/);
  });

  it.each(["all proved", "other claim unresolved", "other claim failed"])("keeps recovered retrieval local to its proved claim: %s", async scenario => {
    answer(honest({ "matter-886-stands": missing, ...(scenario === "all proved" ? {} : { "lead-0": missing }) }));
    research.mockImplementation(async (...args) => {
      if ((args[1] as string).includes("One step from final approval")) {
        (args.at(-1) as Row).onIncomplete();
        return { verdict: "contradicted", quote: ADOPTION, ref: "section:11654", explanation: "Adopted in June." };
      }
      if (scenario === "other claim failed") (args.at(-1) as Row).onIncomplete();
      return { verdict: "not_found", quote: null, ref: null, explanation: "No support." };
    });
    readRecord.mockResolvedValue("Motion at Council (2020-06-29), agenda item 2486: Bylaw No. 1891 (ADOPTION)\n" + ADOPTION + "\nRESULT: CARRIED");
    const result = await check();
    expect(result.flags).toHaveLength(1);
    expect(result.flags[0].research?.verified).toBe(true);
    if (scenario === "all proved") expect(result.coverage).toBeNull();
    else expect(result.coverage).toMatch(scenario === "other claim failed" ? /^Coverage incomplete:/ : /^Coverage notes \(1\):/);
  });

  it("keeps a record conflict for the editor even if only the follow-up found it", async () => {
    const db = fakeSupabase(tables());
    answer(honest({ "matter-886-stands": missing }));
    research.mockResolvedValue({ verdict: "supported", quote: ADOPTION, ref: "section:11654" });
    const original=json.getMockImplementation()!;
    json.mockImplementation(async (call:Row)=>{
      const response=await original(call);
      if(call.schemaName==="property_completion" && call.prompt.includes("Bylaw No. 1891 (FIRST READING)")) {
        for(const f of response.data.findings)f.decisionState="conflicting_record";
      }
      return response;
    });
    readRecord.mockResolvedValue("Motion at Council (2020-06-29), agenda item 2486: Bylaw No. 1891 (FIRST READING)\n" + ADOPTION + "\nRESULT: CARRIED");
    const result = await check(db);
    expect(result.coverage).toMatch(/^Coverage conflict: The record disagrees with itself/);
    expect(result.flags).toEqual([]);
  });

  it("does not count a missing page verdict as a note", async () => {
    answer(prompt => honest()(prompt).slice(1));
    expect((await check()).coverage).toMatch(/^Coverage incomplete: The verifier did not return one verdict/);
  });

  it("does not let a successful reader mask a failed non-Studio verifier", async () => {
    answer(() => { throw new Error("verifier unavailable"); });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await check()).coverage).toBe("Coverage incomplete: The record check failed to finish.");
    } finally { log.mockRestore(); }
  });

  it.each(["missing", "duplicate", "throw"])("does not mistake a %s independent verdict for insufficient evidence", async failure => {
    answer(honest());
    const original = json.getMockImplementation()!;
    json.mockImplementation(async (call: Row) => {
      const reply = await original(call);
      if (call.schemaName === "citation_entailment") {
        if (failure === "throw") throw new Error("verifier offline");
        const verdicts = reply.data.verdicts;
        if (failure === "duplicate") verdicts.push(verdicts[0]);
        else verdicts.shift();
      }
      return reply;
    });
    expect((await check()).coverage).toMatch(/^Coverage incomplete: Independent citation verification did not finish/);
  });

  it.each(["throw", "failed tool", "read"])("keeps failed follow-up work incomplete: %s", async failure => {
    answer(honest({ "lead-0": missing }));
    if (failure === "throw") research.mockRejectedValue(new Error("offline"));
    if (failure === "failed tool") research.mockImplementation(async (...args) => {
      (args.at(-1) as Row).onIncomplete();
      return { verdict: "not_found" };
    });
    if (failure === "read") {
      research.mockResolvedValue({ verdict: "contradicted", quote: ADOPTION, ref: "section:11654" });
      readRecord.mockRejectedValue(new Error("read failed"));
    }
    expect((await check()).coverage).toMatch(/^Coverage incomplete: A follow-up search or record read did not finish/);
  });
});

const route = vi.hoisted(() => ({ db: null as any }));
vi.mock("../../app/lib/supabase.server", () => ({ getSupabaseAdminClient: () => route.db }));
vi.mock("../../app/services/page-visibility.server", () => ({ notFoundIfHidden: async () => {} }));

// Run the real public loader + markup and feed that HTML to the same check as the toolbar.
async function renderLot(db: any) {
  route.db = db;
  const { createMemoryRouter, RouterProvider } = await import("react-router");
  const { default: PropertyDetail, loader } = await import("../../app/routes/property-detail");
  const { data: property } = await db.from("properties").select("*").single();
  const path = "/properties/" + property.slug;
  const request = new Request("https://openlangford.test" + path);
  const loaderData = await loader({ request, params: { slug: property.slug } } as any);
  const router = createMemoryRouter([{ id: "root", path, element: h(PropertyDetail, { loaderData } as any) }], { initialEntries: [path] });
  const html = "<html><head><title>" + property.address + "</title></head><body><main>" +
    renderToStaticMarkup(h(RouterProvider, { router })) + "</main></body></html>";
  return { path, html, check(content = html) {
    setPageRenderer(async () => new Response(content));
    return runCheck(db, "https://openlangford.test", path);
  } };
}

// Actual item and motion IDs, condensed wording. The staff report, meetings and links are local stand-ins.
function lot(address: string, id: number, title: string, rows: Row[], sections: Row[] = []) {
  const slug = (s: string) => s.toLowerCase().replaceAll(" ", "-");
  const [civic_number, ...street] = address.split(" ");
  return tables({
    properties: [{ id: 1, slug: slug(address), address, civic_number, street: street.join(" "), hidden: false, meta: {} }],
    property_links: [{ id: 1, property_id: 1, matter_id: id, agenda_item_id: rows[0].id, hidden: false }],
    matters: [{ id, title, slug: slug(title), first_seen: rows[0].meetings.meeting_date, last_seen: rows.at(-1)!.meetings.meeting_date,
      meta: { timeline_headlines: Object.fromEntries(rows.map(r => [r.id, r.headline])) } }],
    agenda_items: rows, motions: rows.flatMap(r => r.motions), documents: sections.map(s => s.documents), document_sections: sections,
  });
}

describe("separate votes and separate sites in one property timeline", () => {
  const meeting = (id: number, date: string) => ({ ...meetings.april, id, slug: date + "-regular-council", meeting_date: date });
  const april = meeting(1, "2023-04-03");
  const delay = "That Council direct staff to bring Bylaw No. 2012 to the following Council meeting in order to consider 2nd and 3rd readings.";
  const readings = "THAT Council give Bylaw No. 2012 second and third readings; AND That prior to bylaw adoption the applicant provide a section 219 covenant which ensures that two of the units will remain as rental units at below market rent for a period of not less than ten years.";
  const vantilburg = () => lot("2772 Vantilburg Crescent", 1954, "Townhome rezoning", [
    { ...item(4869, 1954, april, "BYLAW NO. 2012 (SECOND AND THIRD READINGS)", [
      { ...motion(2908, 4869, 1954, april, delay), disposition: "Substantive", result: "DEFEATED" },
      { ...motion(2909, 4869, 1954, april, readings), disposition: "Substantive", meta: { individual_vote_coverage: "reconstructed_complete" },
        votes: Array.from({ length: 7 }, (_, i) => ({ person_id: i + 1, vote: i === 6 ? "No" : "Yes" })) },
    ]), headline: "Townhome rezoning advanced 6–1 with rental and other conditions" },
  ], [section(23491, { id: 100, meetings: april, meeting_id: 1, category: "Minutes" }, 4869,
    "BYLAW NO. 2012\nMOVED BY: A\nSECONDED: B\n" + delay + "\nDEFEATED.\nMOVED BY: A\nSECONDED: C\n" + readings + "\nCARRIED.", 1)]);

  it("passes the reading, not the failed deferral, and catches old markup even if both motions are cited as support", async () => {
    const page = await renderLot(fakeSupabase(vantilburg()));
    answer(honest({ "step-4869": { verdict: "supported", citations: ["motion:2908", "motion:2909"], source: null } }));
    const fresh = await page.check();
    expect(fresh.page.entries.find(e => e.key === "step-4869")?.text).toContain("Passed · Townhome rezoning advanced 6–1");
    expect(verifyCalls()[0].prompt).toContain("main vote: motion:2909");
    expect(verifyCalls()[0].prompt).toContain("RESULT: CARRIED | VOTE 6–1");
    expect(fresh.flags).toEqual([]);
    expect(research).not.toHaveBeenCalled();
    const stale = await page.check(page.html.replace(">Passed<", ">Defeated<"));
    expect(stale.flags).toContainEqual(expect.objectContaining({ key: "step-4869", problem: "wrong_detail",
      research: expect.objectContaining({ verified: true, ref: "motion:2909", quote: expect.stringContaining("VOTE 6–1") }) }));
  });

  it("keeps an editor's headline on both the public page and its check", async () => {
    const t = vantilburg();
    t.matters[0].meta.staff_headlines = { 4869: "Townhouse development passed second and third readings with rental conditions" };
    const page = await renderLot(fakeSupabase(t));
    answer(honest({ "step-4869": { verdict: "supported", citations: ["motion:2909"], source: null } }));
    const checked = await page.check();
    expect(checked.page.entries.find(e => e.key === "step-4869")?.text).toContain("Townhouse development passed second and third readings with rental conditions");
    expect(verifyCalls()[0].prompt.split("\nRECORDS\n")[0]).toContain("Townhouse development passed second and third readings with rental conditions");
    expect(checked.flags).toEqual([]);
    expect(checked.coverage).toBeNull();
  });

  it("rejects citing only the delay, even if the judge would otherwise accept it", async () => {
    const page = await renderLot(fakeSupabase(vantilburg()));
    answer(honest({ "step-4869": { verdict: "supported", citations: ["motion:2908"], source: null } }));
    await page.check();
    expect(research).toHaveBeenCalledTimes(1);
  });

  // Exercise the real reread formatter and reader route; only the model's
  // responses are mocked. Even a completely permissive citation judge must
  // not turn the deferral's defeat into a contradiction or proposed edit.
  it.each(["supported", "contradicted"] as const)("rejects a %s finding from the wrong reread motion", async verdict => {
    const page = await renderLot(fakeSupabase(vantilburg()));
    const real = await vi.importActual<typeof import("../../app/services/record-research.server")>("../../app/services/record-research.server");
    readRecord.mockImplementation((db, ref) => real.readRecord(db as any, ref as string));
    answer(honest({ "step-4869": { verdict: "contradicted", source: delay, reason: "The motion failed.", fix: "Say the townhome rezoning was defeated." } }));
    research.mockResolvedValue({ verdict, ref: "motion:2908", quote: delay + "\nRESULT: DEFEATED", explanation: "The motion failed." });
    const checked = await page.check();
    expect(readRecord).toHaveBeenCalledTimes(1);
    expect(checked.flags).toEqual([]);
    expect(checked.coverage).toMatch(/^Coverage notes \(1\):/);
    expect(json.mock.calls.filter(([call]) => call.schemaName === "citation_entailment")).toHaveLength(0);
  });

  it("accepts the actual operative reread motion, not the formatting of the selected passage", async () => {
    const page = await renderLot(fakeSupabase(vantilburg()));
    const real = await vi.importActual<typeof import("../../app/services/record-research.server")>("../../app/services/record-research.server");
    readRecord.mockImplementation((db, ref) => real.readRecord(db as any, ref as string));
    answer(honest({ "step-4869": { verdict: "cannot_check", source: null, reason: "Find the actual vote.", fix: null } }));
    research.mockResolvedValue({ verdict: "supported", ref: "motion:2909", quote: readings + "\nRESULT: CARRIED (vote 6–1)", explanation: "The readings carried." });
    const checked = await page.check();
    expect(checked.flags).toEqual([]);
    expect(checked.coverage).toBeNull();
    const gate = json.mock.calls.find(([call]) => call.schemaName === "citation_entailment")![0];
    const [proof] = JSON.parse(gate.prompt.split("CASES\n")[1]);
    expect(proof).toMatchObject({ ref: "motion:2909", heading: expect.stringContaining("Motion at"), passage: expect.stringContaining("RESULT: CARRIED (vote 6–1)") });
  });

  it.each(["supported", "contradicted"] as const)("rejects a %s finding from the wrong motion embedded in a reread item", async verdict => {
    const page = await renderLot(fakeSupabase(vantilburg()));
    const real = await vi.importActual<typeof import("../../app/services/record-research.server")>("../../app/services/record-research.server");
    readRecord.mockImplementation((db, ref) => real.readRecord(db as any, ref as string));
    answer(honest({ "step-4869": { verdict: "contradicted", source: delay, reason: "The motion failed.", fix: "Say the townhome rezoning was defeated." } }));
    research.mockResolvedValue({ verdict, ref: "item:4869", quote: delay + " | RESULT: DEFEATED", explanation: "The motion failed." });
    const checked = await page.check();
    expect(readRecord).toHaveBeenCalledTimes(1);
    expect(checked.flags).toEqual([]);
    expect(checked.coverage).toMatch(/^Coverage notes \(1\):/);
    expect(json.mock.calls.filter(([call]) => call.schemaName === "citation_entailment")).toHaveLength(0);
  });

  const meeting1 = meeting(2, "2021-09-20"), meeting2 = meeting(3, "2021-10-18"), meeting3 = meeting(4, "2024-10-21");
  const title = "BYLAW NO. 2207 - City of Langford Permissive Tax Exemption Bylaw No. 2147, Amendment No. 1";
  const enactment = `## BYLAW NO. 2207
The Council of the City of Langford, in open meeting assembled, hereby enacts as follows:
1. City of Langford Permissive Tax Exemption Bylaw No. 2147, 2023 is amended as follows:
a) By adding as Section 1 (lx):
lx. All land and improvements, located at 2832 Bryn Maur Rd, owned by Goldstream Masonic Hall Association.
2. This Bylaw may be cited for all purposes as “City of Langford Permissive Tax Exemption Bylaw No. 2147, Amendment No. 1, Bylaw No. 2207, 2024".`;
  const jacklin = (text = enactment, address = "3024 Jacklin Road") => lot(address, 985, "Permissive tax exemptions", [
    { ...item(4916, 985, meeting1, "Request for permissive tax exemptions", [
      motion(2955, 4916, 985, meeting1, "That Council approve the proposed church and community tax exemptions.")]), headline: "Council approved the proposed exemption list" },
    { ...item(4930, 985, meeting1, "BYLAW NO. 1979 (FIRST, SECOND AND THIRD READINGS)", [
      motion(2967, 4930, 985, meeting1, "That Council give Bylaw No. 1979 first, second and third readings.")]), headline: "Tax exemptions became one step from final approval" },
    { ...item(3027, 985, meeting2, "BYLAW NO. 1979 (ADOPTION)", [
      motion(1962, 3027, 985, meeting2, "That Council adopt Bylaw No. 1979.")]), headline: "Council made the community tax exemptions final" },
    { ...item(3713, 985, meeting3, title, [
      motion(2313, 3713, 985, meeting3, "THAT Council adopt City of Langford Permissive Tax Exemption Bylaw No. 2147, Amendment No. 1, Bylaw No. 2207, 2024.")]),
      related_address: [], headline: "Council made Masonic Hall’s new property tax exemption final" },
  ], [{ ...section(49672, { id: 101, meetings: meeting3, meeting_id: 4, category: "Agenda" }, 3713, text, 2), section_title: "BYLAW NO. 2207" }]);

  it("keeps shared exemptions and later readings/adoption, not another lot's single-site amendment", async () => {
    const db = fakeSupabase(jacklin());
    const page = await renderLot(db);
    expect(page.html).not.toContain("Masonic Hall");
    answer(honest(Object.fromEntries([[4916, 2955], [4930, 2967], [3027, 1962]].map(([id, ref]) =>
      ["step-" + id, { verdict: "supported", citations: ["motion:" + ref], source: null }]))));
    const checked = await page.check();
    expect(checked.page.entries.filter(e => e.key.startsWith("step-")).map(e => e.key).sort()).toEqual(["step-3027", "step-4916", "step-4930"]);
    expect(statementIds(verifyCalls()[0].prompt).sort()).toEqual(["step-3027", "step-4916", "step-4930"]);
    expect(checked.flags).toEqual([]);
    const old = await renderLot(fakeSupabase(jacklin("")));
    const stale = await page.check(old.html);
    expect(stale.flags).toContainEqual(expect.objectContaining({ key: "step-3713", problem: "different_story",
      research: expect.objectContaining({ verified: true, ref: "section:49672", quote: expect.stringContaining("2832 Bryn Maur") }) }));
  });

  it.each([
    ["the same civic number", enactment, "2832 Bryn Maur Road"],
    ["a civic range", enactment, "2832-2834 Bryn Maur Road"],
    ["an unrelated bylaw", enactment.replace("2207", "9999")],
    ["a list", enactment.replace("2832", "3024 Jacklin Road and 2832")],
    ["a multi-site schedule", enactment.replace("lx.", "Schedule A and lx.")],
    ["an incomplete section", enactment.split("2. This")[0]],
    ["a report mentioning the address", enactment.replace("hereby enacts", "reports")],
    ["an exception to a wider clause", enactment.replace("lx.", "Except for")],
  ])("keeps the step where the evidence is %s", async (_, text, address = "3024 Jacklin Road") => {
    const page = await renderLot(fakeSupabase(jacklin(text, address)));
    expect(page.html).toContain("Masonic Hall");
  });

  it("honours a direct link and editor hides, and never takes down the page on lookup failure", async () => {
    const t = jacklin();
    const db = fakeSupabase(t, (table, fields) => table === "document_sections" && fields === "id, agenda_item_id, section_title, section_text");
    const unresolved = await renderLot(db);
    expect(unresolved.html).toContain("Masonic Hall");
    expect((await claimsAndRecords(db, unresolved.path, []))?.incomplete?.join(" ")).toContain("some bylaws");
    t.property_links.push({ ...t.property_links[0], id: 2, agenda_item_id: 3713 });
    expect((await renderLot(fakeSupabase(t))).html).toContain("Masonic Hall");
    t.properties[0].meta = { staff_hidden_timeline_steps: [3713] };
    const hidden = await renderLot(fakeSupabase(t));
    expect(hidden.html).not.toContain("Masonic Hall");
    expect((await claimsAndRecords(fakeSupabase(t), hidden.path, [{ key: "step-3713", text: "Masonic Hall" }]))?.propertyConflicts).toEqual([]);
  });
});

describe("the subject of a numbered property vote", () => {
  const meeting = (id: number, date: string) => ({ ...meetings.april, id, slug: date + "-regular-council", meeting_date: date });
  const minutesAt = (m: Row) => ({ id: m.id, meetings: m, meeting_id: m.id, category: "Minutes" });
  const questions = () => json.mock.calls.filter(([c]) => c.schemaName === "citation_entailment")
    .flatMap(([c]) => JSON.parse(c.prompt.split("CASES\n")[1]));
  const votes = (refs: Record<string, string[]>) =>
    answer(honest(Object.fromEntries(Object.entries(refs).map(([id,citations]) => [id,{verdict:"supported",citations,source:null}]))));

  it("gives both Tanhill votes their own same-file subject, not another clause or another proposal", async () => {
    const sep = meeting(828,"2011-09-06"), oct = meeting(830,"2011-10-03");
    const name = "City of Langford Revitalization Tax Exemption Bylaw No. 1346";
    const title = 'BYLAW NO. 1346\n“' + name + '”';
    const adopt = "That Council adopt Bylaw No. 1346.";
    const read = "That Council give Bylaw No. 1346 First, Second and Third Reading.";
    const clause = "That Council 1) Give 1st, 2nd and 3rd readings to Bylaw No. 1346 “" + name +
      "”, as drafted, to authorize tax exemption for the 43 unit rental housing project at 2683, 2687, 2691 and 2695 Tanhill Place";
    const words = clause + "; 2) Give three readings to Bylaw No. 1371 to authorize another project.";
    const report = "### d) Staff report on rental housing. MOVED BY: A SECONDED: B " + words + " **CARRIED.**";
    const t = lot("2683 Tanhill Place",3113,"Revitalization tax exemption bylaw",[
      { ...item(11827,3113,oct,title + " (ADOPTION)",[motion(6776,11827,3113,oct,adopt)]), headline:"Tax exemption bylaw made final" },
      { ...item(11859,3113,sep,title + " (FIRST, SECOND AND THIRD READING)",[motion(6794,11859,3113,sep,read)]), headline:"Tax exemption bylaw given three readings" },
    ],[
      section(41591,minutesAt(sep),null,report,1),
      section(41602,minutesAt(oct),null,title + " (ADOPTION) MOVED BY: A SECONDED: B " + adopt + " CARRIED.",1),
    ]);
    const page = await renderLot(fakeSupabase(t));
    votes({"step-11827":["motion:6776"], "step-11859":["motion:6794"]});
    const checked = await page.check();
    expect(checked.coverage).toBeNull();
    expect(questions()).toHaveLength(2);
    for (const q of questions()) {
      expect(q.passages).toHaveLength(1);
      const p = q.passages[0];
      expect(p.passage).toContain(q.id === "step-11827" ? adopt : read);
      expect(p.heading).toContain(name);
      expect(p.identity).toContainEqual(expect.objectContaining({ selector:"section:41591/1", kind:"same_file", passage:clause.slice(clause.indexOf(name) - 1) }));
      expect(JSON.stringify(q)).not.toContain("1371");
    }
    expect(research).not.toHaveBeenCalled();
    for (const bad of [
      report.replace("CARRIED","DEFEATED"), report.replace("Give 1st","Consider giving 1st"),
      report.replaceAll("1346","1371"), report.replace(name, "Another Bylaw No. 1346"),
      report.replace(name, "Unrelated " + name), report.replace(name, name + " Amendment"),
      report.replace("Give 1st", "If approved, give 1st").replace("as drafted", "subject to changes"),
    ]) {
      t.document_sections[0].section_text = bad;
      votes({"step-11827":["motion:6776"], "step-11859":["motion:6794"]});
      await page.check();
      expect(JSON.stringify(questions())).not.toContain("43 unit");
    }
  });

  it("links the exact minutes span, never a nearby vote; a stale selector needs a new selection", async () => {
    const dec = meeting(127,"2016-12-05");
    const adopt = "That Council adopt Bylaw No. 1661.";
    const correct = 'BYLAW NO. 1661 “Zoning (1144-1198 Goldstream Ave)” (ADOPTION) MOVED BY: A SECONDED: B ' + adopt + ' CARRIED';
    const other = 'BYLAW NO. 1667 (FIRST READING) MOVED BY: A SECONDED: B That Council give Bylaw No. 1667 first reading. CARRIED';
    const t = lot("1192 Goldstream Avenue",765,"Goldstream area rezoning",[
      { ...item(2006,765,dec,"BYLAW NO. 1661",[motion(1277,2006,765,dec,adopt)]), headline:"Goldstream area zoning amendment adopted" },
    ],[section(9191,minutesAt(dec),null,correct + " " + other,1)]);
    const page = await renderLot(fakeSupabase(t));
    votes({"step-2006":["motion:1277"]});
    await page.check();
    const prompt = verifyCalls()[0].prompt;
    expect(prompt).toContain("[cite motion:1277] MOTION: " + adopt);
    expect(prompt).toContain("[cite section:9191/1] " + correct + " [end section:9191/1] [cite section:9191/2] " + other);
    expect(questions()[0].passages[0].identity).toEqual([expect.objectContaining({selector:"section:9191/1",passage:correct})]);
    const wrong = ["motion:1277","section:9191/2"];
    const feedback = vi.fn();
    research.mockImplementation(async (...args) => {
      const anchor = args[7] as any;
      for (const citations of [wrong, ["section:9191"], ["motion:1277","malformed payload"], ["motion:1277","section:9191/1"]])
        feedback(anchor.selectionError({citations,ref:null,quote:null}));
      return {verdict:"supported", citations:wrong, quote:null, ref:null};
    });
    votes({"step-2006":wrong});
    expect((await page.check()).coverage).toContain("Couldn’t verify:");
    expect(feedback.mock.calls.map(([v])=>v)).toEqual([
      expect.stringContaining("1667"), expect.stringContaining("section:9191"), expect.stringContaining("(malformed)"), undefined]);
    expect(questions()).toEqual([]);
    research.mockResolvedValue({verdict:"supported", citations:["motion:1277"], quote:null,ref:"section:9191/2"});
    expect((await page.check()).coverage).toContain("Couldn’t verify:");
    expect(questions()).toEqual([]);
    research.mockResolvedValue({verdict:"supported", citations:[], quote:null,ref:"motion:1277"});
    expect((await page.check()).coverage).toBeNull();
    expect(questions()[0].passages[0].selector).toBe("motion:1277");
    votes({"step-2006":wrong});
    research.mockResolvedValue({verdict:"supported", citations:["[cite motion:1277], [cite section:9191/1]"], quote:null,ref:null});
    expect((await page.check()).coverage).toBeNull();
    expect(questions()[0].passages.map((p:Row)=>p.selector)).toEqual(["motion:1277","section:9191/1"]);
  });

  it("an omnibus excerpt takes its file from its own attached document, not a separate Station Avenue vote", async () => {
    const text = "Bylaw No. 1766 A BYLAW TO AMEND BYLAW NO. 300. PID 004-973-291 & 004-973-305 (942 & 948 Jenkins Ave) in the portions shown shaded on Schedule A. " +
      "| Zone | Bylaw No. | Legal Description | RM2A | 1766 | " + "Long document. ".repeat(110);
    const dec = meeting(68, "2018-04-03");
    const t = tables({
      properties: [{id:1,slug:"948-jenkins-avenue",address:"948 Jenkins Avenue",civic_number:"948",street:"Jenkins Avenue",meta:{}}],
      matters: [], property_links: [{id:1,property_id:1,agenda_item_id:920,matter_id:null,hidden:false}],
      agenda_items:[item(920,null as any,dec,"BYLAWS")],
      motions:[motion(641,920,0,dec,"That Council give Bylaw No. 1756 Second and Third Readings.")],
      document_sections:[section(5002,minutesAt(dec),920,text,1)],
    });
    const db = fakeSupabase(t);
    const path = "/properties/948-jenkins-avenue";
    const excerpt = " · “ …004-973-291 & 004-973-305 (942 & 948 Jenkins Ave) in the portions shown shaded on Schedule A. Zone Bylaw No. Legal Description RM2A 1766… ”";
    const check = async (headline: string) => {
      setPageRenderer(async () => new Response('<html><main><h1>948 Jenkins</h1><li data-review-entry="item-920">' + headline + excerpt + '</li></main></html>'));
      votes({"item-920":["section:5002/1"]});
      return runCheck(db,"https://openlangford.test",path);
    };
    expect((await check("Bylaws")).coverage).toBeNull();
    expect(questions()[0].passages[0].ref).toBe("section:5002");
    expect((await check("Bylaws adopted")).coverage).toContain("Couldn’t verify:");
    expect(questions()).toEqual([]);
    t.document_sections.push(section(5003,minutesAt(dec),920,text.replace("1766", "1768"),2));
    expect((await check("Bylaws")).coverage).toContain("Couldn’t verify:");
    expect(questions()).toEqual([]);
  });
});

it.each(["instruction","conditions","false approval","defeated","repair"])("checks the actual narrative independently of the timeline badge: %s",async kind=>{
  const dec = {...meetings.april,id:164,meeting_date:"2025-03-03"};
  const consider="Consider first, second and third readings to Bylaw No. 2120.";
  const instruction="Instruct staff to bring back a revised fee schedule and engage a consultant";
  const condition="Require that the applicant make a contribution before development begins";
  const words = kind==="conditions"?condition:instruction;
  const vote = "THAT Council: " + words + "\nAND " + consider;
  const headline = kind==="false approval"?"The bylaw is now in force":kind==="conditions"?"Applicant must make a contribution before development":
    kind==="defeated"?"Council rejected the request for revised fees":"Staff were instructed to bring back a revised fee schedule";
  const row = {...item(2711,989,dec,"Bylaw No. 2120",[{
    ...motion(1743,2711,989,dec,vote),result:kind==="defeated"?"DEFEATED":"CARRIED",
  }]),headline};
  const page = await renderLot(fakeSupabase(lot("2827 Knotty Pine Road",989,"Development fees",[row])));
  answer(honest({"step-2711":{verdict:"supported",citations:["motion:1743"],source:null}}));
  const original=json.getMockImplementation()!;
  let attempts=0;
  json.mockImplementation(async(call:Row)=>{
    const reply=await original(call);
    if(call.schemaName==="property_completion" && kind==="false approval")
      reply.data.findings.find((v:Row)=>v.id==="step-2711").decisionState="only_proposed";
    if(call.schemaName!=="citation_entailment")return reply;
    for (const q of JSON.parse(call.prompt.split("CASES\n")[1])) {
      if(q.id!=="step-2711")continue;
      attempts++;
      expect(q.timeline).toMatchObject({badge:kind==="defeated"?"Defeated":"Passed",narrative:expect.stringContaining(headline)});
      expect(q.passages[0].passage).toContain(vote);
      reply.data.verdicts.find((v:Row)=>v.id===q.id).proof=[{
        fact:headline, selector:"motion:1743",
        quote:kind==="repair"&&attempts===1?"unbacked invented wording":kind==="false approval"?consider:kind==="defeated"?"DEFEATED":words,
        effect:kind==="false approval"?"adopted":kind==="defeated"?"vote_outcome":"direction",
        instrument:kind==="false approval"?"Bylaw 2120":null,readings:[],
      }, {fact:q.timeline.badge,selector:"motion:1743",quote:kind==="defeated"?"RESULT: DEFEATED":"RESULT: CARRIED",
        effect:"vote_outcome",instrument:null,readings:[]}];
    }
    return reply;
  });
  const result=await page.check();
  if(kind==="false approval")expect(result.coverage).toContain("Couldn’t verify:");
  else expect(result.coverage).toBeNull();
  expect(attempts).toBe(kind==="repair"?2:1);
});

it("reads a multi-file notice packet as a packet, without crediting the neighbor's vote to this address",async()=>{
  const dec={...meetings.april,id:68,meeting_date:"2020-06-01"};
  const notices=[
    "Notice of Intent for Development Variance Permit DVP20-0007 at 1091 Irwin Road.",
    "Notice of Intent for Development Variance Permit DVP20-0013 at 951 Walfred Road.",
    "Notice of Intent for Development Variance Permit DVP20-0014 at 1001 Hannington Road.",
    "Notice of Intent for Temporary Use Permit TU20-0007 at 1121 Bearspaw Plateau.",
  ];
  const issued="That Council issue Development Variance Permit DVP20-0007 at 1091 Irwin Road.";
  const t=tables({
    properties:[{id:1,slug:"1121-bearspaw-plateau",address:"1121 Bearspaw Plateau",civic_number:"1121",street:"Bearspaw Plateau",meta:{}}],
    matters:[],property_links:[{id:1,property_id:1,agenda_item_id:285,matter_id:null,hidden:false}],
    agenda_items:[item(285,null as any,dec,"NOTICE OF INTENT")],
    motions:[motion(42,285,0,dec,issued)],
    document_sections:notices.map((n,i)=>section(2099+i,{id:68,meetings:dec,meeting_id:68,category:"Agenda"},285,n,i)),
  });
  const db=fakeSupabase(t);
  const path="/properties/1121-bearspaw-plateau";
  const check=async(headline:string,refs:string[],effect:string,quote:string,verdict="states")=>{
    setPageRenderer(async()=>new Response('<html><main><h1>1121 Bearspaw Plateau</h1><li data-review-entry="item-285">'+headline+'</li></main></html>'));
    answer(honest({"item-285":{verdict:"supported",citations:refs,source:null}}));
    const prior=json.getMockImplementation()!;
    json.mockImplementation(async(call:Row)=>{
      const response=await prior(call);
      if(call.schemaName==="citation_entailment"){
        const [c]=JSON.parse(call.prompt.split("CASES\n")[1]);
        expect(c.omnibus).toMatchObject({address:"1121 Bearspaw Plateau",localSelectors:["section:2102/1"]});
        expect(c.claim).toContain("1121 Bearspaw Plateau");
        response.data.verdicts=[{id:c.id,verdict,proof:verdict==="states"?refs.map((selector,i)=>({
          fact:headline,selector,quote:refs.length===4?notices[i]:quote,effect,instrument:effect==="issued"?"DVP 20-0007":null,readings:[],
        })):[]}];
      }
      return response;
    });
    return runCheck(db,"https://openlangford.test",path);
  };
  const listing="Notice of Intent · Notices of intent were listed for several development variance permit applications and a temporary use application.";
  expect((await check(listing,notices.map((_,i)=>"section:"+(2099+i)+"/1"),"proposal",notices[0])).coverage).toBeNull();
  // Even a judge that misreads a neighboring carried issue as an actual
  // action for Bearspaw can't use that out-of-file action to prove it.
  expect((await check("Council issued the permit",["motion:42"],"issued",issued)).coverage).toMatch(/^Coverage notes \(1\):/);
  // A generic packet description alone also cannot prove actual issuance.
  expect((await check("Council issued the permit",["section:2102/1"],"issued",notices[3])).coverage).toMatch(/^Coverage notes \(1\):/);
  // A claim that actually names a file has the same strict file gate as before.
  const other=await check("DVP20-0013 was issued",["motion:42"],"issued",issued);
  expect(other.coverage).toContain("Couldn’t verify:");
  expect(json.mock.calls.some(([c])=>c.schemaName==="citation_entailment")).toBe(false);
});

it.each([
  {id:"registration", claim:"The transfer was registered on June 29.", record:"The transfer was registered when the registrar processed the deed on June 29.", state:"completed"},
  {id:"conveyance", claim:"The land conveyance was recorded on June 29.", record:"Staff reported that the land registry recorded the conveyance on June 29.",state:"completed"},
  {id:"closure",claim:"In 2020, Council sold 33 m² of closed road here for $25,000.",record:MINUTES_9A,state:"not_recorded"},
  {id:"agreement",claim:"Council sold the strip for $25,000.",record:"That Council enter into an agreement to sell the strip at 2895 West Shore Parkway for $25,000. CARRIED.",state:"agreed"},
  {id:"agreement-only",claim:"Council agreed to sell the strip for $25,000.",record:"That Council enter into an agreement to sell the strip at 2895 West Shore Parkway for $25,000. CARRIED.",state:"not_claimed"},
  {id:"condition",claim:"The owner paid $25,000.",record:"If the owner paid $25,000, the City would transfer the strip of closed road.",state:"conditional"},
  {id:"deposit",claim:"The deposit was received.",record:"A $5,000 deposit is required before the transfer.",state:"conditional"},
  {id:"payment",claim:"The owner paid $25,000.",record:"The owner paid $25,000 when the deed was signed; the registration will occur next month.",state:"completed"},
  {id:"timeout",claim:"The transfer was registered on June 29.",record:"The transfer was registered on June 29.",state:"timeout"},
])("reads the exact completed event rather than assuming a 2895 West Shore sale: $id",async fixture=>{
  scopeAs(id=>id!=="lead-0"?null:fixture.id==="agreement-only"?"formal_action":"implementation");
  const t=tables({document_sections:fixture.id==="closure"?document_sections:[...document_sections,section(99991,minutes,2486,fixture.record,4)]});
  t.properties[0].meta.summary=fixture.claim;
  const page=await renderLot(fakeSupabase(t));
  const selected=fixture.id==="closure"?"section:11654/1":"section:99991/1";
  answer(honest({"lead-0":{verdict:"supported",citations:[selected],source:null}}));
  const original=json.getMockImplementation()!;
  let seen=0;
  json.mockImplementation(async(call:Row)=>{
    if(call.schemaName!=="property_completion")return original(call);
    const input=JSON.parse(call.prompt.split("CASES\n")[1]);
    const findings=input.cases.map((c:Row)=>{
      if(c.id!=="lead-0")return {id:c.id,siteState:"same_site",siteProof:mockSiteProof(input,c),decisionState:"established",classification:"not_claimed",unsupportedActions:[],events:[]};
      seen++;
      const source=input.sources.find((p:Row)=>c.sources.includes(p.id)&&p.selector===selected);
      expect(source?.passage).toContain(fixture.id==="closure"?ADOPTION:fixture.record.split(" CARRIED")[0]);
      if(fixture.state==="timeout")throw new Error("completion inference timed out");
      return {id:c.id,siteState:"same_site",siteProof:mockSiteProof(input,c),decisionState:"established",classification:fixture.state==="not_claimed"?"not_claimed":"completed_events",
        unsupportedActions:[],events:fixture.state==="not_claimed"?[]:[{fact:fixture.claim,state:fixture.state,
          source:fixture.state==="not_recorded"?null:source.id,quote:fixture.state==="not_recorded"?null:source.passage}]};
    });
    return {data:{findings}};
  });
  const result=await page.check();
  expect(seen).toBe(["closure","agreement"].includes(fixture.id)?0:1);
  if(["completed","not_claimed"].includes(fixture.state))expect(result.coverage).toBeNull();
  else if(fixture.state==="timeout")expect(result.coverage).toContain("Coverage incomplete: Independent citation verification did not finish");
  else expect(result.coverage).toMatch(/^Coverage notes \(1\):/);
  expect(result.flags).toEqual([]);
});

it("checks a rewritten property lead using freshly scoped primary passages and the same completion audit",async()=>{
  scopeAs(()=>"implementation");
  const {recheckPropertyFix}=await import("../../app/services/property-fix.server");
  const happened="The transfer was registered when the registrar processed the deed on June 29.";
  const t=tables({document_sections:[...document_sections,section(99991,minutes,2486,happened,4)]});
  const db=fakeSupabase(t);
  for (const fixture of [
    {claim:"The transfer was registered on June 29.",selected:"section:99991/1",state:"completed",expected:"supported"},
    {claim:"Council sold 33 m² for $25,000.",selected:"section:11654/1",state:"not_recorded",expected:"cannot_check"},
  ]) {
    const claims=[{id:"lead",key:null,text:"Page lead: "+fixture.claim}];
    json.mockReset().mockImplementation(async call=>{
      const payload=JSON.parse(call.prompt.split("CASES\n")[1] || "null");
      if(call.schemaName==="page_recheck"){
        expect(call.prompt).toContain("[cite "+fixture.selected+"]");
        expect(call.prompt).toContain("Each passage is enclosed");
        return {data:{verdicts:[{id:"lead",verdict:"supported",source:null,citations:[fixture.selected],reason:"claimed support",fix:null}]}};
      }
      if(call.schemaName==="citation_entailment"){
        const [c]=payload;
        expect(c.requireProof).toBe(true);
        expect(c.passages[0].selector).toBe(fixture.selected);
        return {data:{verdicts:[{id:"lead",verdict:"states",proof:[{
          fact:fixture.claim,selector:fixture.selected,quote:c.passages[0].passage,
          effect:"recorded_fact",instrument:null,readings:[],
        }]}]}};
      }
      if(call.schemaName==="property_completion"){
        const [c]=payload.cases;
        const source=payload.sources.find((p:Row)=>p.id===c.sources[0]);
        return {data:{findings:[{id:"lead",siteState:"same_site",siteProof:mockSiteProof(payload,c),decisionState:"established",classification:"completed_events",unsupportedActions:[],events:[{
          fact:fixture.claim,state:fixture.state,source:fixture.state==="completed"?source.id:null,quote:fixture.state==="completed"?source.passage:null,
        }]}]}};
      }
      throw new Error("unexpected call");
    });
    expect((await recheckPropertyFix(db,"2895-west-shore-parkway",claims)).get("lead")?.verdict).toBe(fixture.expected);
    if(fixture.state==="completed")expect(json.mock.calls.map(([c])=>c.schemaName)).toEqual(["page_recheck","citation_entailment","property_completion"]);
    else expect(json.mock.calls.map(([c])=>c.schemaName)).not.toContain("property_completion");
  }
});

it("keeps the Selwyn mixed-vote direction check complete despite exact heading as navigation context",async()=>{
  const meeting={...meetings.april,id:136,meeting_date:"2016-06-01"};
  const title="REPORTS b) Bylaw No. 1641 & 1642 - Application to rezone 647 and 667 Redington Avenue and 2478 and 2482 Selwyn Road";
  const words="That Council: 1. Consider first reading to Bylaw Nos. 1641 and 1642 as presented; 2. Require the applicant to enter into a contract to construct the trail.";
  const headline="Council set conditions for Redington and Selwyn development";
  const t=lot("2478 Selwyn Road",811,"Redington Avenue and Selwyn Road rezoning",[
    {...item(2176,811,meeting,title,[motion(1414,2176,811,meeting,words)]),headline},
  ]);
  const page=await renderLot(fakeSupabase(t));
  answer(honest({"step-2176":{verdict:"supported",citations:["motion:1414"],source:null}}));
  const original=json.getMockImplementation()!;
  json.mockImplementation(async(call:Row)=>{
    const response=await original(call);
    if(call.schemaName==="citation_entailment"){
      const q=JSON.parse(call.prompt.split("CASES\n")[1]).find((c:Row)=>c.id==="step-2176");
      if(q){
        const nav=q.timeline.narrative.match(/ · (Part of .*)$/)[1];
        response.data.verdicts.find((v:Row)=>v.id===q.id).proof=[
          {fact:"Passed",selector:"motion:1414",quote:"RESULT: CARRIED",effect:"vote_outcome",instrument:null,readings:[]},
          {fact:headline+".",selector:"motion:1414",quote:"Require the applicant to enter into a contract to construct the trail.",effect:"direction",instrument:null,readings:[]},
          {fact:nav,selector:"motion:1414",quote:q.passages[0].heading,effect:"recorded_fact",instrument:null,readings:[]},
        ];
      }
    }
    return response;
  });
  const result=await page.check();
  expect(result.coverage).toBeNull();
  expect(research).not.toHaveBeenCalled();
  expect(json.mock.calls.filter(([c])=>c.schemaName==="citation_entailment")).toHaveLength(1);
});

it("a completed secondary negative action judgment becomes a note, not an incomplete check",async()=>{
  const t=lot("2827 Knotty Pine Road",989,"Development fees",[
    {...item(2711,989,meetings.april,"Bylaw No. 2120",[
      motion(1743,2711,989,meetings.april,"That Council: 1. Consider first, second and third readings to Bylaw No. 2120; 2. Direct staff to review the fee schedule."),
    ]),headline:"Council directed staff to review fees and adopted Bylaw No. 2120"},
  ]);
  const page=await renderLot(fakeSupabase(t));
  answer(honest({"step-2711":{verdict:"supported",citations:["motion:1743"],source:null}}));
  const original=json.getMockImplementation()!;
  json.mockImplementation(async(call:Row)=>{
    const response=await original(call);
    if(call.schemaName==="property_completion"){
      const input=JSON.parse(call.prompt.split("CASES\n")[1]);
      for(const c of input.cases)if(c.id==="step-2711")response.data.findings.find((v:Row)=>v.id===c.id).unsupportedActions=[{
        fact:"adopted Bylaw No. 2120",verdict:"only_proposes",source:c.sources[0],quote:"Consider first, second and third readings to Bylaw No. 2120",
      }];
    }
    return response;
  });
  const result=await page.check();
  expect(result.coverage).toMatch(/^Coverage notes \(1\):/);
  expect(result.flags).toEqual([]);
});

it("accepts a separately recorded completion paragraph in minutes, not the operative vote or heading",async()=>{
  const factual="The transfer was registered when the registrar processed the deed on June 29.";
  const wrongHeading="### The transfer was registered on June 29";
  for(const realFact of [true,false]){
    const raw=(realFact?"### Registration report\n\n"+factual:wrongHeading)+"\n\nMOVED BY: A\nSECONDED: B\n\nThat Council receive the report.\n\nCARRIED.";
    const t=tables({document_sections:[...document_sections,section(99991,minutes,2486,raw,4)]});
    const claim="The transfer was registered on June 29.";
    t.properties[0].meta.summary=claim;
    const page=await renderLot(fakeSupabase(t));
    answer(honest({"lead-0":{verdict:"supported",citations:["section:99991/1"],source:null}}));
    const prior=json.getMockImplementation()!;
    json.mockImplementation(async(call:Row)=>{
      const response=await prior(call);
      const payload=call.prompt.includes("CASES\n")?JSON.parse(call.prompt.split("CASES\n")[1]):null;
      if(call.schemaName==="citation_entailment"){
        const q=payload.find((c:Row)=>c.id==="lead-0");
        if(q)response.data.verdicts.find((v:Row)=>v.id===q.id).proof=[
          {fact:claim,selector:"section:99991/1",quote:realFact?factual:"The transfer was registered on June 29",
            effect:"completed_event",instrument:null,readings:[]},
        ];
      }
      if(call.schemaName==="property_completion"){
        for(const c of payload.cases)if(c.id==="lead-0")Object.assign(response.data.findings.find((v:Row)=>v.id===c.id),
          {siteState:"same_site",decisionState:"established",classification:"completed_events",events:[{fact:claim,state:"completed",source:c.sources[0],quote:factual}]});
      }
      return response;
    });
    const result=await page.check();
    if(realFact)expect(result.coverage).toBeNull();
    else expect(result.coverage).toMatch(/^Coverage notes \(1\):/);
    expect(result.flags).toEqual([]);
  }
});

it("recognizes a loose same-meeting notice packet by its exact leading agenda heading, not the first imported neighboring motion",async()=>{
  const dec={...meetings.april,id:32,meeting_date:"2021-02-16"};
  const entries=[
    ["DVP20-0007 - 3003 Irwin Road","That Development Variance Permit No. DVP20-0007 be issued at 3003 Irwin Road."],
    ["DVP20-0013 - 738 & 742 Walfred Road","That Development Variance Permit No. DVP20-0013 be issued at 738 and 742 Walfred Road."],
    ["DVP20-0014 - 1995 & 2000 Hannington Road","That Development Variance Permit No. DVP20-0014 be issued at 1995 and 2000 Hannington Road."],
    ["TU20-0007 - 1121 Bearspaw Plateau","That Temporary Use Permit No. TUP20-0007 be issued subject to the stated parking terms."],
  ];
  const packet=(heading:string)=>"## 9. "+heading+"\n\n"+entries.map(([title,words],i)=>
    "### "+String.fromCharCode(97+i)+") "+title+"\n\nMOVED BY: A\nSECONDED: B\n\n"+words+"\n\nCARRIED.").join("\n\n");
  const doc={id:32,meeting_id:32,meetings:dec,category:"Minutes"};
  const t=tables({
    properties:[{id:1,slug:"1121-bearspaw-plateau",address:"1121 Bearspaw Plateau",civic_number:"1121",street:"Bearspaw Plateau",meta:{}}],
    matters:[],property_links:[{id:1,property_id:1,agenda_item_id:285,matter_id:null,hidden:false}],
    agenda_items:[item(285,null as any,dec,"NOTICE OF INTENT")],motions:[motion(8012,285,0,dec,entries[0][1])],
    documents:[doc],document_sections:[section(2099,doc,null,packet("NOTICE OF INTENT"),1)],
  });
  const db=fakeSupabase(t);
  const path="/properties/1121-bearspaw-plateau";
  const headline="Notice of Intent · Notices of intent were listed for several development variance permit applications and a temporary use application.";
  const check=async(text:string,refs:string[],effect:string)=>{
    setPageRenderer(async()=>new Response('<html><main><h1>1121 Bearspaw Plateau</h1><li data-review-entry="item-285">'+text+'</li></main></html>'));
    answer(honest({"item-285":{verdict:"supported",citations:refs,source:null}}));
    const prior=json.getMockImplementation()!;
    json.mockImplementation(async(call:Row)=>{
      const reply=await prior(call);
      if(call.schemaName==="citation_entailment"){
        const [c]=JSON.parse(call.prompt.split("CASES\n")[1]);
        expect(c.omnibus).toMatchObject({address:"1121 Bearspaw Plateau",localFiles:["TUP 20-0007"],localSelectors:["section:2099/4"]});
        reply.data.verdicts[0].proof=c.passages.map((p:Row)=>({fact:text,selector:p.selector??p.ref,
          quote:p.passage,effect,instrument:null,readings:[]}));
      }
      return reply;
    });
    return runCheck(db,"https://openlangford.test",path);
  };
  expect((await check(headline,entries.map((_,i)=>"section:2099/"+(i+1)),"proposal")).coverage).toBeNull();
  expect((await check("Council issued the permit",["motion:8012"],"issued")).coverage).toMatch(/^Coverage notes \(1\):/);
  // A merely mentioned notice title in a different leading packet does
  // not change the record's scope, even when nearby passages match the lot.
  t.document_sections[0].section_text=packet("OTHER BUSINESS")+"\n\nNotice of Intent";
  expect((await check(headline,entries.map((_,i)=>"section:2099/"+(i+1)),"proposal")).coverage).toContain("Couldn’t verify:");
});

it("indexes the Westhills staff report and opens unlabelled same-file pages only on a direct read",async()=>{
  const {itemRecords}=await import("../../app/services/page-verify.server");
  const {sectionReader,citedPassages}=await import("../../app/services/property-passages.server");
  const {namesProperty}=await import("../../app/services/property-search.server");
  const meeting={id:50,meeting_date:"2026-06-29",title:"Special Council"};
  const packet={id:162,meeting_id:50,category:"Agenda"};
  const header="Staff Report to Special Council\n\nDATE: Monday, June 29, 2026\nDEPARTMENT: Land Development\nAPPLICATION NO.: DVP26-0005\n";
  const report=header+"SUBJECT:  1320 Westhills Drive - Application for a Development Variance Permit\n\nEXECUTIVE SUMMARY:\nWesthills Land Corp. (Westhills) has applied for a Development Variance Permit (DVP) to facilitate the dedication of 1.0 hectare of foreshore as Park along Langford Lake.";
  const scope={civic_number:"1320",street:"Westhills Drive",files:[],deferred:new Map()};
  const local=new Map();
  const db=fakeSupabase({
    agenda_items:[item(1377,212,meeting,"Development Variance Permit Application - 1320 Westhills Drive"),
      item(6708,212,{id:394,meeting_date:"2026-07-20"},"DVP26-0005 - 1320 Westhills Drive (Notice of Intent)")],
    documents:[packet,{...packet,id:215,meeting_id:95}],
    document_sections:[
      section(3237,packet,null,report,18),
      section(3238,packet,null,report.replace("Westhills Drive","WESTHILLS DR."),19),
      section(3239,packet,null,report.replace("0005","0006").replace("1320","13201"),20),
      section(3240,packet,null,header+"Attachment A: Foreshore dedication plan",21),
      section(3241,{...packet,id:215},null,report,22),
      section(3242,packet,null,report.replace("0005","0006").replace("1320","1322")+" Nearby: 1320 Westhills Drive.",23),
    ],
  });
  const records=await itemRecords(db,[1377,6708],local,scope);
  expect(records.text).toContain("[cite section:3237/1]");
  expect(records.text).toContain("[cite section:3238/1]");
  expect(local.get("section:3237/1").quote).toContain("dedication of 1.0 hectare");
  expect(records.text).not.toContain("DVP26-0006");
  const index=new Map([["subject",local],["other",new Map()]]);
  const scopes=new Map([["subject",scope]]);
  const reader=sectionReader(index,scopes,"subject");
  expect(citedPassages(reader.index,"subject",["section:3240/1"])).toEqual([]);
  expect(reader.open("section:3240")).toContain("[cite section:3240/1]");
  expect(citedPassages(reader.index,"subject",["section:3240/1"])[0].quote).toContain("Attachment A");
  expect(citedPassages(index,"subject",["section:3240/1"])).toEqual([]);
  expect(sectionReader(index,scopes,"other").open("section:3240")).toBeUndefined();
  for(const ref of ["section:3239","section:3241","section:3242","section:9999"])expect(reader.open(ref)).toBeUndefined();
  expect(namesProperty("13201 Westhills Drive",scope)).toBe(false);
  const valley={civic_number:"3306",street:"Happy Valley Road"};
  expect(namesProperty("3300, 3306, 3310, 3326, 3338, 3340, & 3344 Happy Valley Rd.",valley)).toBe(true);
  expect(namesProperty("3300–3344 Happy Valley Road",valley)).toBe(false);
  expect(namesProperty("3306 Happy Valley",valley)).toBe(true);
  expect(namesProperty("3306 Happy Valley Avenue",valley)).toBe(false);
  expect(namesProperty("3306–3344 Happy Valley Road",valley)).toBe(true);
  expect(namesProperty("3306/3312 Happy Valley Rd",valley)).toBe(true);
  expect(namesProperty("2895 Westshore Parkway",{civic_number:"2895",street:"West Shore Parkway"})).toBe(true);
  expect(namesProperty("101-2745 Goldstream Avenue",{civic_number:"101",street:"Goldstream Avenue"})).toBe(false);
  expect(namesProperty("101-2745 Goldstream Avenue",{civic_number:"2745",street:"Goldstream Avenue"})).toBe(true);
});

it("recovers the loose Happy Valley committee resolution even though the minutes cite servicing and zoning bylaws too",async()=>{
  const {itemRecords}=await import("../../app/services/page-verify.server");
  const meeting={id:670,meeting_date:"2013-01-21",title:"Regular Council"};
  const doc={id:391,meeting_id:670,category:"Unsigned Minutes"};
  const committee="Planning, Zoning & Affordable Housing Committee — Rezoning at 3300, 3306, 3310, 3326, 3328, 3338, 3340 and 3344 Happy Valley Road";
  const minutes="## 10. Committee Resolutions\n\n### a) Planning, Zoning & Affordable Housing Committee – January 14th, 2013\n\n"+
    "#### 1. Application to Rezone 3300, 3306, 3310, 3326, 3328, 3338, 3340 and 3344 Happy Valley Road from GR2 (Greenbelt Residential 2) and RS3 (Residential Small Lot 3) to RS3 (Residential Small Lot 3) and Allow Suites on Lots over 300 m2 as Part of a 50-lot Residential Subdivision (File: Z11-0030 -3300/06/10/25/28/38/40/44)\n\n"+
    "**Moved by:** Councillor Wade\n**Seconded:** Councillor Sifert\n\nThat Council give First Reading to Bylaw No. 1384, as shown in Appendix A attached to this report, to amend the zoning designation of the properties located at 3300, 3306, 3310, 3326, 3328, 3338, 3340 and 3344 Happy Valley Road "+
    "from GR2 (Greenbelt Residential 2) and RS3 (Residential Small Lot 3) to RS3 (Residential Small Lot 3) and to allow secondary suites on lots 300m2 or greater in area on the subject properties, subject to the following terms and conditions:\n"+
    "That the applicant design the storm drainage system to Bylaw No. 1000 standards.\n\nCARRIED.";
  const local=new Map();
  const db=fakeSupabase({
    agenda_items:[item(8427,1991,meeting,committee),item(8467,1991,meeting,"BYLAW NO. 1384 — Langford Zoning Bylaw, Amendment No. 336 (3326 Happy Valley Road), 2012 — First Reading")],
    documents:[doc], document_sections:[section(39188,doc,null,minutes,1)],
  });
  const scope={civic_number:"3310",street:"Happy Valley Road",files:["Bylaw 1384","Z 11-0030"],deferred:new Map()};
  const records=await itemRecords(db,[8427,8467],local,scope);
  expect(records.covered).toEqual(new Set([8427,8467]));
  expect(records.text).toContain("[cite section:39188/1]");
  expect(local.get("section:39188/1").quote).toContain("That Council give First Reading to Bylaw No. 1384");
});
