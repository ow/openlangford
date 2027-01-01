import { describe, expect, it, vi } from "vitest";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { TimelineStep } from "../../app/components/matter/timeline-step";
import { readPage } from "../../app/services/page-check.server";
import { claimsAndRecords, verifyAgainstRecords, visibleAgendaClaims, visibleBadgeClaim } from "../../app/services/page-verify.server";
import { applyRecheck } from "../../app/lib/page-recheck";

const { json, research, readRecord } = vi.hoisted(() => ({ json: vi.fn(), research: vi.fn(async (..._args: unknown[]) => null as any), readRecord: vi.fn(async () => "") }));
vi.mock("../../app/services/ai/index.server", () => ({ getAiClient: () => ({ json }) }));
vi.mock("../../app/services/record-research.server", () => ({ research, readRecord, CHECK_STATEMENT: {} }));
import { itemRecords } from "../../app/services/page-verify.server";

/** A read-only fake of the Supabase query builder over in-memory tables: select, in, eq, is, order and range, enough
 * for itemRecords. Embedded selects (meetings(meeting_date)) are stored on the rows as given. */
function fakeSupabase(tables: Record<string, Record<string, unknown>[]>) {
  return {
    from(table: string) {
      let rows = [...(tables[table] || [])];
      let from = 0, to = Infinity;
      const q: any = {
        select: () => q,
        in: (col: string, vals: unknown[]) => { rows = rows.filter((r) => vals.includes(r[col])); return q; },
        eq: (col: string, val: unknown) => { rows = rows.filter((r) => r[col] === val); return q; },
        not: (col:string, op:string, value:unknown) => { rows=rows.filter(r=>(r[col]??null)!==value);return q; },
        is: (col: string, val: unknown) => { rows = rows.filter((r) => (r[col] ?? null) === val); return q; },
        order: () => q,
        range: (a: number, b: number) => { from = a; to = b; return q; },
        maybeSingle: () => Promise.resolve({ data: rows[0] || null, error: null }),
        then: (resolve: (v: unknown) => void) => resolve({ data: rows.slice(from, to + 1), error: null }),
      };
      return q;
    },
  } as any;
}

// Jan 20, 2020: the Public Hearing Policy item has its staff report attached but no motion; the decision is only in
// the meeting's minutes, which the import left unattached.
const minutes = `6. REPORTS a) Public Hearing Policy - Staff Report (Administration) MOVED BY: COUNCILLOR BLACKWELL
That Council approve Council Policy POL-0155-ADMIN, the Public Hearing Policy. CARRIED.`;
const tables = {
  agenda_items: [
    { id: 973, meeting_id: 73, title: "Public Hearing Policy - Staff Report (Administration)", meetings: { meeting_date: "2020-01-20" } },
    { id: 974, meeting_id: 73, title: "West Shore Parks and Recreation Society 2020 Budget - Staff Report (Finance)", meetings: { meeting_date: "2020-01-20" } },
  ],
  motions: [{ id: 1, agenda_item_id: 974, text_content: "That Council receive the 2020 budget.", result: "CARRIED", votes: [] }],
  extracted_documents: [{ agenda_item_id: 973, title: "Staff Report: Public Hearing Policy", key_facts: ["Sets rules for public hearings"] }],
  document_sections: [
    { id: 5155, document_id: 227, agenda_item_id: 973, section_title: "Staff Report: Public Hearing Policy", section_text: "Staff recommend the policy.", section_order: 1 },
    { id: 5132, document_id: 228, agenda_item_id: null, section_title: "MINUTES", section_text: minutes, section_order: 1 },
    { id: 5133, document_id: 228, agenda_item_id: null, section_title: "MINUTES", section_text: "b) West Shore Parks and Recreation Society 2020 Budget: received.", section_order: 2 },
  ],
  documents: [{ id: 227, meeting_id: 73 }, { id: 228, meeting_id: 73 }],
};

describe("itemRecords and the meeting's minutes", () => {
  it("gives an item with a report but no motion the minutes paragraph that names its subject", async () => {
    const { text, covered } = await itemRecords(fakeSupabase(tables), [973]);
    expect(text).toContain("DOCUMENT TEXT: Staff Report: Public Hearing Policy: Staff recommend the policy.");
    expect(text).toContain("MINUTES OR REPORT TEXT FROM THIS MEETING (section:5132; may concern other items): 6. REPORTS a) Public Hearing Policy");
    expect(text).toContain("That Council approve Council Policy POL-0155-ADMIN, the Public Hearing Policy. CARRIED.");
    expect(covered.has(973)).toBe(true);
  });

  it("reports the outstanding source count only once and passes distinct linked meetings for research", async () => {
    const records = { ...tables, matters:[{id:500,slug:"test",plain_english_summary:"Staff said 2.95%.",meta:{}}], agenda_items:tables.agenda_items.map(i=>({...i,matter_id:500})) };
    const page = readPage("<main><h1>Test</h1></main>");
    const coverage = { warning:null };
    json.mockReset().mockResolvedValueOnce({ data:{verdicts:[{id:"summary-0",verdict:"not_in_record"}]} });
    research.mockResolvedValueOnce(null);
    await verifyAgainstRecords(fakeSupabase(records),"/matters/test",page,coverage);
    expect(research.mock.lastCall?.at(-1)).toMatchObject({matterId:500,meetingIds:[73]});
    expect(coverage.warning).toBe("Checked 1 of 1 submitted claim; 1 remains unverified.");
  });

  it("adds minutes to an item even when its motion is recorded", async () => {
    const { text } = await itemRecords(fakeSupabase(tables), [974]);
    expect(text).toContain("MOTION: That Council receive the 2020 budget.");
    expect(text).toContain("West Shore Parks and Recreation Society 2020 Budget: received.");
  });

  it("retains same-day Strandlund adoption by exact bylaw number without unrelated minutes", async () => {
    const fixture = {
      agenda_items: [{ id:4204, meeting_id:1423, title:"9.5 Consider Adopting Road Closure Bylaw No. 2074 (Strandlund Avenue)", meetings:{meeting_date:"2022-06-06"}}],
      motions:[{id:2,agenda_item_id:4204,text_content:"THAT Council consider adopting Bylaw No. 2074.",result:"CARRIED",votes:[]}],
      documents:[{id:3425,meeting_id:1423,category:"Minutes"}],
      document_sections:[
        {id:100,document_id:3425,agenda_item_id:null,section_text:"12.14 BYLAW NO. 2074 — THATCouncil adopt Bylaw No. 2074. Motion CARRIED."},
        {id:101,document_id:3425,agenda_item_id:null,section_text:"12.15 BYLAW NO. 2095 — THATCouncil adopt Bylaw No. 2095. Motion CARRIED."},
      ],
    };
    const {text}=await itemRecords(fakeSupabase(fixture),[4204]);
    expect(text).toContain("THATCouncil adopt Bylaw No. 2074. Motion CARRIED.");
    expect(text).not.toContain("2095");
  });

  it("does not attach unrelated carried loose minutes to an item at the same meeting", async () => {
    const records={...tables, documents:[{id:228,meeting_id:73,category:"Minutes"}],
      document_sections:[{id:5132,document_id:228,agenda_item_id:null,section_text:minutes}]};
    const {text}=await itemRecords(fakeSupabase(records),[974]);
    expect(text).not.toContain("Council approve Council Policy POL-0155-ADMIN");
  });

  it("limits concurrency, not coverage, and folds twelve unknown claims into one coverage note without flags", async () => {
    const summary=Array.from({length:12},(_,i)=>"Staff said "+i+" permits were issued.").join(" ");
    const page=readPage("<main><h1>Test</h1></main>");
    const records={matters:[{id:500,slug:"test",plain_english_summary:summary,meta:{}}],
      agenda_items:[{id:973,matter_id:500,meeting_id:73,title:"Report",meetings:{meeting_date:"2020-01-20"}}]};
    const coverage={warning:null};
    let active=0, peak=0;
    research.mockReset().mockImplementation(async()=>{
      peak=Math.max(peak,++active);
      await Promise.resolve();
      active--;
      return null;
    });
    json.mockReset().mockResolvedValueOnce({data:{verdicts:Array.from({length:12},(_,i)=>({id:"summary-"+i,verdict:"cannot_check",source:null,reason:"Missing records",fix:null}))}});
    const flags=await verifyAgainstRecords(fakeSupabase(records),"/matters/test",page,coverage);
    expect(peak).toBe(4);
    expect(research).toHaveBeenCalledTimes(12);
    expect(research.mock.calls.map(call=>call[3])).toEqual(Array(12).fill(2));
    expect(flags).toEqual([]);
    expect(coverage.warning).toContain("12 remain unverified");
  });

  it("does not count a neighbour's quote as verified support for the wrong item", async () => {
    const page=readPage('<main><h1>Test</h1></main>');
    const records={...tables, matters:[{id:500,slug:"test",plain_english_summary:"Council adopted the Public Hearing Policy.",meta:{}}], agenda_items:tables.agenda_items.map(i=>({...i,matter_id:500}))};
    const quote="That Council receive the 2020 budget.";
    json.mockReset().mockResolvedValueOnce({data:{verdicts:[{id:"summary-0",verdict:"supported",source:quote,reason:"Motion carried",fix:null}]}})
      .mockResolvedValueOnce({data:{verdicts:[{id:"summary-0",verdict:"does_not_state"}]}});
    research.mockReset().mockResolvedValue(null);
    const coverage={warning:null};
    const flags=await verifyAgainstRecords(fakeSupabase(records),"/matters/test",page,coverage);
    expect(json.mock.calls[1][0].prompt).toContain(quote);
    expect(coverage.warning).toContain("1 remains unverified");
    expect(flags).toEqual([]);
  });

  it("gives a section that names two items in full once, and points back to it", async () => {
    const both = { ...tables, agenda_items: [...tables.agenda_items,
      { id: 975, meeting_id: 73, title: "Public Hearing Policy - Presentation", meetings: { meeting_date: "2020-01-20" } }] };
    const { text } = await itemRecords(fakeSupabase(both), [973, 975]);
    expect(text.match(/That Council approve Council Policy/g)).toHaveLength(1);
    expect(text).toContain("MINUTES OR REPORT TEXT FROM THIS MEETING (section:5132): the same text as given under ITEM 973.");
  });
});

// The public Jan 18, 2016 Penwood Road minutes record conditional approval; the old topic's
// agenda description incorrectly said the minutes did not record a decision.
describe("visible matter agenda claims", () => {
  const headline = "Staff report on Penwood Road duplex strata conversion";
  const description = "Staff report for a strata-title conversion application for a detached duplex at 1092 and 1096 Penwood Road (no decision recorded in provided minutes).";
  const item = {
    id: 1674, matter_id: 679, meeting_id: 111,
    title: "REPORTS — SUB15-0032 — Strata-Title Conversion of a Detached Duplex — 1092 and 1096 Penwood Road (Land Development)",
    plain_english_summary: description,
    meetings: { slug: "2016-01-18-regular-council", meeting_date: "2016-01-18", organizations: { name: "Council" } }, motions: [],
  };
  const path = "/matters/penwood-road";
  const tables = {
    matters: [{ id: 679, slug: "penwood-road", plain_english_summary: "A proposed strata-title conversion of a detached duplex at 1092 and 1096 Penwood Road.",
      meta: { status_line: "Land Development staff report presented Jan 18, 2016.", timeline_headlines: { "1674": headline, "1675": "Hidden headline" } } }],
    agenda_items: [item, { ...item, id: 1675 }],
    documents: [{ id: 352, meeting_id: 111 }],
    document_sections: [{ id: 1, document_id: 352, agenda_item_id: null, section_order: 1,
      section_text: "c) SUB15-0032 — Strata-Title Conversion of a Detached Duplex — 1092 and 1096 Penwood Road — Staff Report (Land Development). That Council: 1. Approved the proposed strata titling of 1092 and 1096 Penwood Road; 2. Direct staff to ensure any outstanding payments with Westshore Environmental Services (WSES) have been settled; 3. Direct staff to obtain an acceptable architecture's report. CARRIED." }],
  };
  const rendered = (title = headline, text = description) => readPage(renderToStaticMarkup(h(MemoryRouter, null,
    h("main", null, h("h1", null, "Penwood Road"), h("ol", null, h("li", { id: "timeline-agenda-1674" },
      h(TimelineStep, { item: { ...item, plain_english_summary: text }, headline: title, docs: [] })))))));

  it("checks both the headline and the visible false description with the minutes, but not a hidden item", async () => {
    const page = rendered();
    const input = await claimsAndRecords(fakeSupabase(tables), path, page.entries);
    expect(input?.claims).toEqual([
      expect.objectContaining({ id: "summary-0" }),
      expect.objectContaining({ id: "status" }),
      { id: "line-1674", key: "agenda-1674", text: "Timeline line for item 1674: " + headline },
      { id: "body-1674", key: "agenda-1674", text: "Timeline description for item 1674: " + description },
    ]);
    expect(input?.records).toContain("Approved the proposed strata titling");
    expect(input?.records).toContain("CARRIED.");
    const quote = "Approved the proposed strata titling of 1092 and 1096 Penwood Road";
    research.mockReset().mockResolvedValueOnce({ verdict: "contradicted", explanation: "The minutes record approval.", quote, ref: "section:352", steps: 1 });
    readRecord.mockResolvedValueOnce(tables.document_sections[0].section_text);
    json.mockReset().mockImplementationOnce(async ({ prompt }) => {
      expect(prompt).toContain("[body-1674] Timeline description for item 1674: " + description);
      expect(prompt).toContain("Approved the proposed strata titling");
      expect(prompt).not.toContain("Hidden headline");
      return { data: { verdicts: [
        { id: "summary-0", verdict: "supported" }, { id: "status", verdict: "supported" }, { id: "line-1674", verdict: "supported" },
        { id: "body-1674", verdict: "contradicted", reason: "The minutes record a carried decision.", source: "Approved the proposed strata titling", fix: "Correct the description." },
      ] } };
    }).mockResolvedValueOnce({ data: { verdicts: [{ id: "body-1674", verdict: "states" }, { id: "body-1674:fix", verdict: "states" }] } });
    const flags = await verifyAgainstRecords(fakeSupabase(tables), path, page.entries);
    expect(json).toHaveBeenCalledTimes(2);
    expect(flags).toEqual([expect.objectContaining({ key: "agenda-1674", problem: "unsupported",
      excerpt: "Timeline description for item 1674: " + description, reason: expect.stringContaining("Contradicted by the record") })]);
  });

  it("rechecks the remaining description even if the fix only changed the headline", () => {
    const page = rendered("Council approved the conversion with conditions");
    const claims = visibleAgendaClaims(page.entries, new Set([1674]), new Set(["agenda-1674"]));
    expect(claims.map(c => c.id)).toEqual(["line-1674", "body-1674"]);
    const result = applyRecheck([{ key: "agenda-1674", problem: "unsupported", reason: "wrong", fix: "fix", excerpt: description, verdict: "agree", fixed: true }],
      [0], new Map([[0, claims.map(c => c.id)]]),
      new Map([["line-1674", { verdict: "supported", reason: "" }], ["body-1674", { verdict: "contradicted", reason: "The recorded approval still contradicts the description." }]]), "now");
    expect(result.flags[0]).toMatchObject({ fixed: false, recheck: { holds: false } });
  });

  it("checks the displayed topic badge and motion-specific badges and decisions, not folded motions", async () => {
    const motions = [
      { id: 11, result: "CARRIED", text_content: "That Council direct staff to prepare a bylaw.", plain_english_summary: "Council adopted the bylaw." },
    ];
    const raw = renderToStaticMarkup(h(MemoryRouter, null, h("main", null,
      h("span", { "data-review-matter-badge": "Adopted" }, "Adopted"),
      h("ol", null, h("li", { id: "timeline-agenda-1674" }, h(TimelineStep, {
        item: { ...item, motions }, headline: "Council requested a bylaw", docs: [],
      }))))));
    const page = readPage(raw);
    expect(page.matterBadge).toBe("Adopted");
    expect(page.entries[0].agendaDecisions).toEqual([{ id: 11, text: "Council adopted the bylaw.", outcome: "Passed" }]);
    expect(visibleBadgeClaim(page)).toEqual([{ id: "badge", key: null, text: "Status badge: Adopted" }]);
    const input = await claimsAndRecords(fakeSupabase({ ...tables, motions: [{ ...motions[0], agenda_item_id: 1674, votes: [] }] }), path, page);
    expect(input?.claims).toEqual(expect.arrayContaining([
      { id: "badge", key: null, text: "Status badge: Adopted" },
      { id: "decision-11", key: "agenda-1674", text: "Decision for item 1674, motion 11: Council adopted the bylaw." },
      { id: "outcome-11", key: "agenda-1674", text: "Outcome badge for item 1674, motion 11: Passed" },
    ]));
    expect(input?.records).toContain("MOTION ID: 11");
    const faded = readPage(renderToStaticMarkup(h(MemoryRouter, null, h("main", null, h("li", { id: "timeline-agenda-1674" },
      h(TimelineStep, { item: { ...item, motions: [{ ...motions[0], text_content: "That Council adopt Bylaw No. 100." }], plain_english_summary: null },
        headline: "Bylaw adopted", docs: [] }))))));
    expect(faded.entries[0].agendaDecisions).toEqual([{ id: 11, outcome: "Adopted" }]); // no visible decision body
    expect(visibleAgendaClaims(faded.entries, new Set([1674])).map(c => c.id)).toEqual(["line-1674", "outcome-11"]);
  });

  it("avoids duplicate headline/body text, uncovered claims, and non-rendered stage explanations", () => {
    expect(visibleAgendaClaims(rendered(headline, headline + ".").entries, new Set([1674])).map(c => c.id)).toEqual(["line-1674"]);
    expect(visibleAgendaClaims(rendered("Charge 5", "Charge 5%").entries, new Set([1674])).map(c => c.id)).toEqual(["line-1674", "body-1674"]);
    expect(visibleAgendaClaims(rendered().entries, new Set())).toEqual([]);
    const oldPage = readPage('<main><li id="timeline-agenda-1674"><h4>' + headline + '</h4><p>' + description + '</p></li></main>');
    expect(visibleAgendaClaims(oldPage.entries, new Set([1674, 1675]), undefined, {
      headlines: { "1674": headline, "1675": "Hidden" }, descriptions: new Map([[1674, description], [1675, "Hidden"]]),
    }).map(c => c.id)).toEqual(["line-1674", "body-1674"]);
    expect(visibleAgendaClaims(oldPage.entries, new Set([1674]), undefined, {
      descriptions: new Map([[1674, "This wasn't rendered."]]),
    })).toEqual([]);
    expect(visibleBadgeClaim({ ...oldPage, body: "No activity since 2016 · Report Follow · Topic" })).toEqual([
      { id: "badge", key: null, text: "Status badge: No activity since 2016" },
    ]);
    const stage = rendered("First reading", "");
    expect(visibleAgendaClaims(stage.entries, new Set([1674])).map(c => c.id)).toEqual(["line-1674"]);
    const cancelled = readPage('<main><li id="timeline-agenda-1674"><h4 data-review-agenda-headline="Cancelled">Cancelled</h4><p>Not a claim</p></li></main>');
    expect(visibleAgendaClaims(cancelled.entries, new Set([1674])).map(c => c.id)).toEqual(["line-1674"]);
    const special = rendered("A & B", 'Council approved "A" & B.');
    expect(visibleAgendaClaims(special.entries, new Set([1674]))[1].text).toContain('Council approved "A" & B.');
  });
});

it("distinguishes a topic with no linked records from a clean review", async () => {
  const review = {warning: null as string | null};
  const page = readPage('<main><h1>Community services</h1><ol><li id="timeline-mention-9">Presentation</li></ol></main>');
  const db = fakeSupabase({matters:[{id:4000,slug:"services",plain_english_summary:"The committee heard a presentation.",meta:{}}]});
  const flags = await verifyAgainstRecords(db,"/matters/services",page,review);
  expect(flags).toEqual([]);
  expect(review.warning).toContain("Couldn’t verify");
});
