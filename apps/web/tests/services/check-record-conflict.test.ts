import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The quick Check of a topic page and of a meeting page, where the record disagrees with itself.
 *
 * Real: motions 7188 and 7189 (October 19, 2015, both CARRIED, "That Council adopt Bylaw No. 1596." and "… 1597.",
 * filed under item titles ending "(FIRST READING)"), minutes section 42150 for that night as stored, and the later
 * adoptions that stand: motion 3683 (Bylaw 1596, May 16, 2016, meeting 366) and motion 303 (Bylaw 1597, February 15,
 * 2016, meeting 43) with their stored item titles. Also Bylaw 1891: items 6206 and 2486 of topic 886, and the
 * adoption that exists only in unattached minutes section 11654. Item ids for 2015 and 2016, the October 2015
 * meeting id, the public-hearing motion, page wording and every other text are made up for the test.
 */
const { json, research, readRecord } = vi.hoisted(() => ({ json: vi.fn(), research: vi.fn(async (..._args: unknown[]) => null as any), readRecord: vi.fn(async (..._args: unknown[]) => "") }));
vi.mock("../../app/services/ai/index.server", () => ({ getAiClient: () => ({ json }) }));
vi.mock("../../app/services/record-research.server", () => ({ research, readRecord, CHECK_STATEMENT: {} }));
vi.mock("../../app/services/review-learning.server", () => ({
  examplesFor: async () => [], approvedGuidance: async () => ({ rules: [], version: null }), recordExample: async () => {},
}));

import { setPageRenderer } from "../../app/lib/page-render.server";
import { coverageState } from "../../app/lib/page-review-types";
import { carriedDecision, checkCitations, citationRef, contestedStep, differentFile, otherBylawHeading } from "../../app/services/citation-gate.server";
import { crossFiledEvidence, extractEvents } from "../../app/services/matter-outcomes.server";
import { runCheck } from "../../app/services/page-check.server";
import { claimsAndRecords } from "../../app/services/page-verify.server";

type Row = Record<string, any>;
const at = (row: Row, path: string): unknown => path.split(".").reduce<any>((v, k) => (Array.isArray(v) ? v[0] : v)?.[k], row) ?? null;
const like = (pattern: string) => new RegExp("^" + pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*").replace(/_/g, ".") + "$", "is");
/** A read-only stand-in for the Supabase query builder over in-memory tables. */
function fakeSupabase(tables: Record<string, Row[]>) {
  return {
    from(table: string) {
      let rows = [...(tables[table] || [])];
      let from = 0, to = Infinity;
      const keep = (f: (r: Row) => boolean) => { rows = rows.filter(f); return q; };
      const q: any = {
        select: () => q, order: () => q,
        in: (col: string, vals: unknown[]) => keep((r) => vals.includes(at(r, col))),
        eq: (col: string, val: unknown) => keep((r) => at(r, col) === val),
        neq: (col: string, val: unknown) => keep((r) => at(r, col) !== val),
        is: (col: string, val: unknown) => keep((r) => at(r, col) === val),
        not: (col: string, _op: string, val: unknown) => keep((r) => at(r, col) !== val),
        ilike: (col: string, pattern: string) => keep((r) => like(pattern).test(String(at(r, col) ?? ""))),
        or: () => q, contains: () => q, textSearch: () => q, gte: () => q, lte: () => q, gt: () => q, lt: () => q,
        limit: (n: number) => { to = Math.min(to, from + n - 1); return q; },
        range: (a: number, b: number) => { from = a; to = b; return q; },
        maybeSingle: () => Promise.resolve({ data: rows[0] || null, error: null }),
        single: () => Promise.resolve({ data: rows[0] || null, error: null }),
        then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
          Promise.resolve({ data: rows.slice(from, to + 1), error: null, count: rows.length }).then(resolve, reject),
      };
      return q;
    },
    rpc: () => Promise.resolve({ data: [], error: null }),
  } as any;
}

// ---------- The records ----------

const shared = JSON.parse(readFileSync(new URL("../../../../shared/fixtures/legislative-decisions.json", import.meta.url), "utf8")) as { records: { name: string; text: string }[] };
const SECTION_42150 = shared.records.find((r) => r.name.startsWith("Section 42150"))!.text;
const ADOPT_1596 = "That Council adopt Bylaw No. 1596.";
const ADOPT_1597 = "That Council adopt Bylaw No. 1597.";
const HEARING = "That Council direct staff to schedule a Public Hearing for Bylaw No. 1596.";
const READINGS_1608 = "That Council give Bylaw No. 1608 second and third readings.";
const ADOPT_1891 = "That Council adopt Bylaw 1891.";
const SECTION_11654 = `9. BYLAWS\n\na) BYLAW NO. 1891\n"Road Closure Bylaw No. 1891 (West Shore Parkway), 2020" (ADOPTION)\n\nMOVED BY: COUNCILLOR SZPAK\nSECONDED: COUNCILLOR SEATON\n\n${ADOPT_1891}\n\nCARRIED.`;
const READINGS_1891 = "That Council give Bylaw No. 1891 first, second and third readings.";

const meetings = {
  oct2015: { id: 812, slug: "2015-10-19-council", title: "Regular Council", meeting_date: "2015-10-19", type: "Regular Council", municipality_id: 1, meta: {} },
  feb2016: { id: 43, slug: "2016-02-15-council", title: "Regular Council", meeting_date: "2016-02-15", type: "Regular Council", municipality_id: 1, meta: {} },
  may2016: { id: 366, slug: "2016-05-16-council", title: "Regular Council", meeting_date: "2016-05-16", type: "Regular Council", municipality_id: 1, meta: {} },
  june8: { id: 808, slug: "2020-06-08-council", title: "Regular Council", meeting_date: "2020-06-08", type: "Regular Council", municipality_id: 1, meta: {} },
  june29: { id: 829, slug: "2020-06-29-council", title: "Regular Council", meeting_date: "2020-06-29", type: "Regular Council", municipality_id: 1, meta: {} },
};
const TITLE_1596 = `BYLAWS j) BYLAW NO. 1596 "Langford Zoning Bylaw, Amendment No. 439, (734 Latoria Rd), 2015"`;
const TITLE_1597 = `BYLAWS k) BYLAW NO. 1597 "Langford Zoning Bylaw, Amendment No. 440, (3416 Hazelwood Rd), 2015"`;
const matters: Row[] = [
  { id: 596, slug: "bylaw-1596-734-latoria-rd", municipality_id: 1, title: "Rezoning of 734 Latoria Rd (Bylaw No. 1596)", identifier: "Bylaw 1596", status: "Adopted", merged_into: null,
    plain_english_summary: "", meta: { status_line: "Council adopted Bylaw No. 1596." } },
  { id: 886, slug: "road-closure-bylaw-1891", municipality_id: 1, title: "Road Closure Bylaw No. 1891 (West Shore Parkway)", identifier: "Bylaw 1891", status: "Active", merged_into: null,
    plain_english_summary: "", meta: { status_line: "One step from final approval." } },
];
const item = (id: number, matter_id: number | null, meeting: Row, title: string, plain_english_summary: string | null = null): Row =>
  ({ id, matter_id, meeting_id: meeting.id, title, plain_english_summary, meetings: meeting });
const motion = (id: number, agenda_item_id: number, text_content: string): Row =>
  ({ id, agenda_item_id, text_content, result: "CARRIED", disposition: null, mover: null, seconder: null, meta: {}, votes: [] });
const section = (id: number, document_id: number, section_text: string): Row => ({ id, document_id, agenda_item_id: null, section_title: null, section_text, section_order: 1 });
/** `staged` is whether the 2015 item titles print the stage, as the real ones do. */
const tables = (staged = true): Record<string, Row[]> => ({
  matters,
  meetings: Object.values(meetings),
  agenda_items: [
    item(7000, 596, meetings.oct2015, TITLE_1596 + (staged ? " (FIRST READING)" : ""), "Council adopted Bylaw No. 1596, the rezoning of 734 Latoria Road."),
    item(7001, null, meetings.oct2015, TITLE_1597 + (staged ? " (FIRST READING)" : ""), "Council adopted Bylaw No. 1597, the rezoning of 3416 Hazelwood Road."),
    item(7002, null, meetings.oct2015, `BYLAWS l) BYLAW NO. 1608 "Langford Zoning Bylaw, Amendment No. 444, 2015" (SECOND AND THIRD READING)`, "Council gave Bylaw No. 1608 second and third readings."),
    item(7400, 596, meetings.may2016, `BYLAW NO. 1596 "Langford Zoning Bylaw, Amendment No. 439, (734 Latoria Rd), 2015" (ADOPTION)`),
    item(7300, null, meetings.feb2016, `BYLAWS a) BYLAW NO. 1597 "Langford Zoning Bylaw, Amendment No. 440, (3416 Hazelwood Rd), 2015" (ADOPTION)`, "Council adopted Bylaw No. 1597."),
    item(6206, 886, meetings.june8, "BYLAWS a) BYLAW NO. 1891 - Road Closure Bylaw No. 1891 (West Shore Parkway)"),
    item(2486, 886, meetings.june29, "BYLAWS a) BYLAW NO. 1891 - Road Closure Bylaw No. 1891 (West Shore Parkway) (ADOPTION)"),
  ],
  motions: [motion(7188, 7000, ADOPT_1596), motion(7190, 7000, HEARING), motion(7189, 7001, ADOPT_1597), motion(7191, 7002, READINGS_1608),
    motion(3683, 7400, ADOPT_1596), motion(303, 7300, ADOPT_1597), motion(5101, 6206, READINGS_1891)],
  documents: [{ id: 9001, meeting_id: 812, category: "Minutes" }, { id: 4011, meeting_id: 829, category: "Minutes" }],
  document_sections: [section(42150, 9001, SECTION_42150), section(11654, 4011, SECTION_11654)],
  extracted_documents: [],
});

// ---------- The pages, as a visitor gets them ----------

const line = (id: number, headline: string, description = "", decisions: [number, string][] = []) =>
  `<li id="timeline-agenda-${id}"><h4 data-review-agenda-headline="${headline}">${headline}</h4>` +
  (description ? `<p data-review-agenda-description="${description}">${description}</p>` : "") +
  decisions.map(([mid, text]) => `<p data-review-agenda-decision-id="${mid}" data-review-agenda-decision="${text}">${text}</p><span data-review-agenda-outcome-id="${mid}" data-review-agenda-outcome="Carried">Carried</span>`).join("") + "</li>";
const topicPage = (m: Row, lines: string) =>
  `<html><head><title>${m.title} | Open Langford</title></head><body><main><h1>${m.title}</h1><p>${m.plain_english_summary}</p><p>${m.meta.status_line}</p><ol>${lines}</ol></main></body></html>`;
const LATORIA = topicPage(matters[0],
  line(7000, "Council adopted Bylaw No. 1596", "Council directed staff to schedule a public hearing for Bylaw No. 1596.", [[7188, ADOPT_1596]]) +
  line(7400, "Council adopted Bylaw No. 1596 in May 2016"));
const CLOSURE = topicPage(matters[1], line(6206, "Council gave the road closure bylaw three readings") + line(2486, "Council adopted the road closure bylaw"));
const MEETING = `<html><head><title>Regular Council, October 19, 2015 | Open Langford</title></head><body><main><h1>Regular Council</h1>` +
  [7000, 7001, 7002].map((id) => `<div data-review-entry="item-${id}">${tables().agenda_items.find((i) => i.id === id)!.plain_english_summary}</div>`).join("") + "</main></body></html>";

// ---------- The model, answered by what each call asks ----------

const statementIds = (prompt: string) => [...prompt.slice(prompt.indexOf("\nSTATEMENTS\n"), prompt.indexOf("\nRECORDS\n")).matchAll(/^\[([^\]]+)\]/gm)].map((m) => m[1]);
/** The verifier answers as the test says; the blind citation judge accepts every case the rules let reach it. */
function answer(verdicts: (id: string) => Row | null) {
  json.mockReset().mockImplementation(async (call: Row) => {
    if (call.schemaName === "page_check") return { model: "test", data: { summary: "Read.", page_issue: null, flags: [] } };
    if (call.schemaName === "page_verify") return { model: "test", data: { verdicts: statementIds(call.prompt).flatMap((id) => { const v = verdicts(id); return v ? [{ id, reason: "Read in the records.", fix: null, ...v }] : []; }) } };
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
    throw new Error("unexpected model call " + call.schemaName);
  });
}
const judged = () => json.mock.calls.map((c) => c[0]).filter((c) => c.schemaName === "citation_entailment")
  .flatMap((c) => JSON.parse(c.prompt.slice(c.prompt.indexOf("CASES\n") + 6)) as { id: string; relation: string; passage: string }[]);
const supported = (source: string | null): Row => ({ verdict: "supported", source });
const check = async (db: any, path: string, html: string) => { setPageRenderer(async () => new Response(html)); return runCheck(db, "https://openlangford.test", path); };
const MOTION_7188 = `Motion at Regular Council (2015-10-19), agenda item 7000: ${TITLE_1596} (FIRST READING)\n${ADOPT_1596}\nRESULT: CARRIED`;
const MOTION_3683 = `Motion at Regular Council (2016-05-16), agenda item 7400: BYLAW NO. 1596 "Langford Zoning Bylaw, Amendment No. 439, (734 Latoria Rd), 2015" (ADOPTION)\n${ADOPT_1596}\nRESULT: CARRIED`;

beforeEach(() => { research.mockReset().mockResolvedValue(null); readRecord.mockReset().mockResolvedValue(""); });

describe("a topic page resting on a record that disagrees with itself (motion 7188)", () => {
  const PATH = "/matters/bylaw-1596-734-latoria-rd";
  const quotes: Record<string, string> = {
    "line-7000": `${ADOPT_1596} | RESULT: CARRIED`, "decision-7188": `${ADOPT_1596} | RESULT: CARRIED`, "outcome-7188": `${ADOPT_1596} | RESULT: CARRIED`,
    "body-7000": `${HEARING} | RESULT: CARRIED`, "line-7400": `${ADOPT_1596} | RESULT: CARRIED | MOTION ID: 3683`,
    // The status is proved by the 2016 adoption, which only its motion id tells apart from the 2015 motion.
    status: `${ADOPT_1596} | RESULT: CARRIED | MOTION ID: 3683`,
  };

  it("does not take the carried motion to adopt under a FIRST READING title as proof, and leaves the item's other statements alone", async () => {
    answer((id) => supported(quotes[id] ?? null));
    const result = await check(fakeSupabase(tables()), PATH, LATORIA);

    // The record reached the verifier whole: the title with its stage, the motion and the minutes for that night.
    const prompt: string = json.mock.calls.map((c) => c[0]).find((c) => c.schemaName === "page_verify").prompt;
    expect(prompt).toContain(`ITEM 7000 (2015-10-19): ${TITLE_1596} (FIRST READING)\n  MOTION: ${ADOPT_1596} | RESULT: CARRIED`);
    expect(prompt).toContain("MINUTES OR REPORT TEXT FROM THIS MEETING (section:42150; may concern other items)");
    // By rule, before any model is asked: the headline and the decision line that say Bylaw 1596 was adopted that night.
    const ids = judged().map((c) => c.id);
    expect(ids).not.toContain("line-7000");
    expect(ids).not.toContain("decision-7188");
    // Still judged as before: that the motion carried, the unrelated step in the same item, and the 2016 adoption.
    expect(ids).toEqual(expect.arrayContaining(["outcome-7188", "body-7000", "line-7400"]));
    // Nothing is flagged on the strength of either side, and the page is not reported as clean.
    expect(result.flags).toEqual([]);
    expect(result.coverage).toContain("2 remain unverified");
    expect(result.coverage).toContain("ITEM 7000 (2015-10-19): the heading over this motion says FIRST READING, and the motion under it adopts Bylaw 1596");
    // The two refused statements are searched, ahead of statements the verifier merely left without a quote.
    expect(research.mock.calls.map((c) => String(c[1]))).toEqual(expect.arrayContaining([expect.stringContaining("Timeline line for item 7000"), expect.stringContaining("Decision for item 7000, motion 7188")]));
  });

  it("refuses the same motion quoted from that night's minutes, and from the motion row when only the minutes print the stage", async () => {
    // The flattened minutes keep the bold outcome; the quote carries no heading of its own.
    answer((id) => supported(id === "line-7000" ? `${ADOPT_1596} **Carried.**` : quotes[id] ?? null));
    await check(fakeSupabase(tables()), PATH, LATORIA);
    expect(judged().map((c) => c.id)).not.toContain("line-7000");

    // The item title prints no stage here. Section 42150, in the same item's records, still says (First Reading).
    answer((id) => supported(quotes[id] ?? null));
    const result = await check(fakeSupabase(tables(false)), PATH, LATORIA);
    expect(judged().map((c) => c.id)).not.toContain("line-7000");
    expect(judged().map((c) => c.id)).toContain("line-7400");
    expect(result.coverage).toContain("the heading over this motion says FIRST READING");
  });

  it("does not let a search turn the contested motion into a correction either way", async () => {
    // The page says first reading; a search "contradicts" it with the motion to adopt. The record proves neither.
    answer((id) => id === "line-7000" ? { verdict: "contradicted", source: `${ADOPT_1596} | RESULT: CARRIED`, fix: "Say Council adopted Bylaw No. 1596 on October 19, 2015." } : supported(quotes[id] ?? null));
    research.mockImplementation(async (_db, question) => String(question).includes("Timeline line for item 7000")
      ? { verdict: "contradicted", quote: ADOPT_1596, ref: "motion:7188", explanation: "The motion adopted the bylaw." } : null);
    readRecord.mockImplementation(async (_db, ref) => ref === "motion:7188" ? MOTION_7188 : "");
    const page = LATORIA.replaceAll("Council adopted Bylaw No. 1596<", "Council gave Bylaw No. 1596 first reading<").replace('headline="Council adopted Bylaw No. 1596"', 'headline="Council gave Bylaw No. 1596 first reading"');
    const result = await check(fakeSupabase(tables()), PATH, page);
    expect(readRecord).toHaveBeenCalledWith(expect.anything(), "motion:7188");
    expect(judged().map((c) => c.id)).not.toEqual(expect.arrayContaining(["line-7000"]));
    expect(judged().map((c) => c.id)).not.toContain("line-7000:fix");
    expect(result.flags).toEqual([]);
  });

  it("keeps the later clean adoption usable: it proves its own row and can correct the 2015 one", async () => {
    answer((id) => supported(quotes[id] ?? null));
    research.mockImplementation(async (_db, question) => String(question).includes("Timeline line for item 7000")
      ? { verdict: "contradicted", quote: ADOPT_1596, ref: "motion:3683", explanation: "Council adopted Bylaw No. 1596 on May 16, 2016, not in October 2015." } : null);
    readRecord.mockImplementation(async (_db, ref) => ref === "motion:3683" ? MOTION_3683 : "");
    const result = await check(fakeSupabase(tables()), PATH, LATORIA);
    expect(judged().filter((c) => c.id === "line-7400")).toHaveLength(1);
    expect(judged()).toContainEqual(expect.objectContaining({ id: "line-7000", relation: "contradicts", passage: ADOPT_1596 }));
    expect(result.flags).toHaveLength(1);
    expect(result.flags[0]).toMatchObject({ key: "agenda-7000", problem: "unsupported", research: { verdict: "contradicted", ref: "motion:3683", verified: true } });
  });
});

describe("a meeting page whose item summaries rest on motions 7188 and 7189", () => {
  it("refuses both adoptions by rule and still judges the unrelated bylaw on the same agenda", async () => {
    answer((id) => supported(id === "item-7000" ? `${ADOPT_1596} | RESULT: CARRIED` : id === "item-7001" ? `${ADOPT_1597} **Carried.**` : id === "item-7002" ? `${READINGS_1608} | RESULT: CARRIED` : null));
    const result = await check(fakeSupabase(tables()), "/meetings/2015-10-19-council", MEETING);
    expect(judged().map((c) => c.id)).toEqual(["item-7002"]);
    expect(result.flags).toEqual([]);
    expect(result.coverage).toContain("2 remain unverified");
    expect(result.coverage).toContain("adopts Bylaw 1596");
    expect(result.coverage).toContain("adopts Bylaw 1597");
    // A meeting with statements left unverified is stored as incomplete, so the bar cannot read "Checked".
    expect(result.coverage).toMatch(/^Coverage incomplete: The record disagrees with itself/);
    expect(coverageState({ ai_checked_at: "2027-01-01T00:00:00Z", ai_page_issue: result.coverage })).toBe("incomplete");
  });

  it("takes the February 2016 adoption of Bylaw 1597 as before (motion 303 under an ADOPTION title)", async () => {
    answer(() => supported(`${ADOPT_1597} | RESULT: CARRIED`));
    const result = await check(fakeSupabase(tables()), "/meetings/2016-02-15-council",
      `<html><body><main><h1>Regular Council</h1><div data-review-entry="item-7300">Council adopted Bylaw No. 1597.</div></main></body></html>`);
    expect(judged().map((c) => c.id)).toEqual(["item-7300"]);
    expect(result.flags).toEqual([]);
    expect(result.coverage).toBeNull();
  });
});

// As a real check went: a topic about delivery access to one house, last before Council in June 2016, with the badge
// "No activity since 2016". The follow-up search found January 2017 minutes in which a resident of that house spoke
// about parking for the variance next door, and the page was flagged "Contradicted by the record". Neither the search
// nor the blind judge had been told what the badge was about. Addresses, names, ids and wording here are made up.
describe("a statement about the topic as a whole, and a record where the topic's address only comes up", () => {
  const PATH = "/matters/delivery-access-to-812-alder-road";
  const access: Row = { id: 1900, slug: "delivery-access-to-812-alder-road", municipality_id: 1, title: "Delivery access to the property at 812 Alder Road", identifier: null,
    status: "Active", merged_into: null, plain_english_summary: "", meta: {} };
  const june2016 = { id: 620, slug: "2016-06-20-council", title: "Regular Council", meeting_date: "2016-06-20", type: "Regular Council", municipality_id: 1, meta: {} };
  const jan2017 = { id: 716, slug: "2017-01-16-council", title: "Regular Council", meeting_date: "2017-01-16", type: "Regular Council", municipality_id: 1, meta: {} };
  const DIRECTION = "That Council direct Engineering to review alternatives for delivery access to 812 Alder Road that preserve street parking.";
  const SPEAKER = "J. Marlow, 812 Alder Road, expressed concern about the loss of street parking if the variance for 816 Alder Road (DVP16-0016) is approved.";
  const NEIGHBOUR = `Minutes (Regular Council, 2017-01-16)\nPUBLIC PARTICIPATION\n${SPEAKER}`;
  const FOLLOW_UP = "That Council approve the revised delivery access for 812 Alder Road recommended by Engineering.";
  const OWN = `Motion at Regular Council (2017-01-16), agenda item 6900: Delivery access to 812 Alder Road\n${FOLLOW_UP}\nRESULT: CARRIED`;
  const db = () => fakeSupabase({
    matters: [access], meetings: [june2016, jan2017],
    agenda_items: [item(6750, 1900, june2016, "Delivery access to 812 Alder Road")],
    motions: [motion(4091, 6750, DIRECTION)],
    documents: [{ id: 9100, meeting_id: 716, category: "Minutes" }],
    document_sections: [section(10566, 9100, "PUBLIC PARTICIPATION\n" + SPEAKER)],
    extracted_documents: [],
  });
  const PAGE = `<html><head><title>${access.title} | Open Langford</title></head><body><main><h1>${access.title}</h1>` +
    `<span data-review-matter-badge="No activity since 2016">No activity since 2016</span><ol>${line(6750, "Council asked Engineering to review delivery access that keeps street parking")}</ol></main></body></html>`;
  const RULE = "A case with topic holds a statement about that topic as a whole";
  /** The verifier leaves the badge unproved; the judge answers a case against the topic as `against` says. */
  const judging = (against: "states" | "does_not_state") => {
    answer((id) => id === "badge" ? { verdict: "cannot_check", source: null } : supported(`${DIRECTION} | RESULT: CARRIED`));
    const rest = json.getMockImplementation()!;
    json.mockImplementation(async (call: Row) => {
      const reply = await rest(call);
      if (call.schemaName === "citation_entailment") for (const v of reply.data.verdicts) if (v.id === "badge") v.verdict = against;
      return reply;
    });
  };
  const found = (quote: string, ref: string, text: string) => {
    research.mockImplementation(async (_db, question) => String(question).includes("Status badge: No activity since 2016")
      ? { verdict: "contradicted", quote, ref, explanation: "A 2017 record names 812 Alder Road." } : null);
    readRecord.mockImplementation(async (_db, r) => r === ref ? text : "");
  };
  const prompts = () => json.mock.calls.map((c) => c[0]).filter((c) => c.schemaName === "citation_entailment").map((c) => String(c.prompt));

  it("tells the search and the blind judge which topic the badge is about, and asks whose request the record is", async () => {
    judging("does_not_state");
    found(SPEAKER, "section:10566", NEIGHBOUR);
    const result = await check(db(), PATH, PAGE);
    // The search is told the topic and what counts as its activity; the first line it searches from is unchanged.
    const context = String(research.mock.calls.find((c) => String(c[1]).includes("Status badge"))![2]);
    expect(context.split("\n")[0]).toBe("Find the dated record for this exact claim. A missing passage is not a contradiction.");
    expect(context).toContain('the topic "Delivery access to the property at 812 Alder Road"');
    expect(context).toContain("settle whose request or\napplication it records");
    // The judge gets the statement, the topic it stands for, and the record's own words. Nothing else about the page.
    expect(judged().find((c) => c.id === "badge")).toEqual({ id: "badge", relation: "contradicts", claim: "Status badge: No activity since 2016",
      topic: "Delivery access to the property at 812 Alder Road", heading: "Minutes (Regular Council, 2017-01-16)", ref: "section:10566", passage: SPEAKER });
    expect(prompts().find((p) => p.includes('"id":"badge"'))).toContain(RULE);
    // A neighbour's application is not this topic's activity: nothing is flagged, and the badge stays unverified.
    expect(result.flags).toEqual([]);
    expect(result.coverage).toContain("1 remain");
  });

  it("gives the topic only with a record offered against a topic-wide statement", async () => {
    judging("does_not_state");
    found(SPEAKER, "section:10566", NEIGHBOUR);
    await check(db(), PATH, PAGE);
    // The timeline entry is about its own item: it carries no topic, and its judging prompt is as it was.
    const entry = judged().find((c) => c.id === "line-6750")!;
    expect(entry).not.toHaveProperty("topic");
    expect(prompts().find((p) => p.includes('"id":"line-6750"'))).not.toContain(RULE);
    const input = await claimsAndRecords(db(), PATH, (await import("../../app/services/page-check.server")).readPage(PAGE));
    expect(input!.claims.map((c) => [c.id, c.topic ?? null])).toEqual([["line-6750", null], ["badge", access.title]]);
  });

  it("still flags the badge from a later record of the topic's own request", async () => {
    judging("states");
    found(FOLLOW_UP, "motion:9001", OWN);
    const result = await check(db(), PATH, PAGE);
    expect(judged().find((c) => c.id === "badge")).toMatchObject({ relation: "contradicts", topic: access.title, passage: FOLLOW_UP });
    expect(result.flags).toEqual([expect.objectContaining({ key: null, problem: "unsupported", excerpt: "Status badge: No activity since 2016",
      research: expect.objectContaining({ verdict: "contradicted", ref: "motion:9001", verified: true }) })]);
  });
});

describe("the rule's reach in the citation gate", () => {
  const record = `ITEM 7000 (2015-10-19): ${TITLE_1596} (FIRST READING)\n  MOTION: ${ADOPT_1596} | RESULT: CARRIED | MOTION ID: 7188\n  MOTION: ${HEARING} | RESULT: CARRIED | MOTION ID: 7190\n` +
    `  MINUTES OR REPORT TEXT FROM THIS MEETING (section:42150; may concern other items): ${SECTION_42150.replace(/\s+/g, " ")}`;
  const q = (claim: string, quote: string, over: Row = {}) => ({ id: "x", claim, quote, record, ...over });

  it("is decided only for the step and the bylaw the contested motion names", () => {
    expect(contestedStep(q("Council adopted Bylaw No. 1596 on October 19, 2015.", `${ADOPT_1596} | RESULT: CARRIED`))).toContain("adopts Bylaw 1596");
    // Either side of the conflict: the heading's reading is not proved by the motion under it.
    expect(contestedStep(q("Council gave the bylaw first reading.", ADOPT_1596))).not.toBeNull();
    // A statement that names no step, one about another bylaw, and a passage that takes another step: not the rule's.
    expect(contestedStep(q("Outcome badge for item 7000, motion 7188: Carried", `${ADOPT_1596} | RESULT: CARRIED`))).toBeNull();
    expect(contestedStep(q("Council adopted Bylaw No. 1608.", `${ADOPT_1596} | RESULT: CARRIED`))).toBeNull();
    expect(contestedStep(q("Council approved a public hearing for Bylaw No. 1596.", `${HEARING} | RESULT: CARRIED`))).toBeNull();
    // The other bylaw in the same minutes is contested on its own account, not because the item's title says so.
    expect(contestedStep(q("Council adopted Bylaw No. 1597.", `${ADOPT_1597} **Carried.**`))).toContain("adopts Bylaw 1597");
  });

  it("does not hold minutes about other items to this item's title, or a clean record to anything", () => {
    // An item whose title prints FIRST READING and names no bylaw; the night's minutes adopt another bylaw cleanly.
    const adoption = `### c) Bylaw No. 1481 “Langford Zoning Bylaw, Amendment No. 389, (Omnibus No. 35), 2013”. **(Adoption)** **Moved by:** Councillor Blackwell **Seconded:** Councillor Wade That Council adopt Bylaw No. 1481. **Carried.**`;
    const other = `ITEM 5000 (2013-10-07): Rezoning of 734 Latoria Rd (FIRST READING)\n  MINUTES OR REPORT TEXT FROM THIS MEETING (section:41675; may concern other items): ${adoption}`;
    expect(contestedStep({ id: "x", claim: "Council adopted Bylaw No. 1481.", quote: "That Council adopt Bylaw No. 1481. **Carried.**", record: other })).toBeNull();
    // Titles that print several stages, or the stage the motion takes, never conflict with it.
    for (const [title, text] of [["(FIRST, SECOND AND THIRD READINGS)", "That Council give Bylaw No. 1700 first reading."], ["(SECOND AND THIRD READINGS AND ADOPTION)", "That Council adopt Bylaw No. 1700."],
      ["(ADOPTION)", "That Council adopt Bylaw No. 1700."], ["- Staff Report", "That Council adopt Bylaw No. 1700."]])
      expect(contestedStep({ id: "x", claim: "Council adopted Bylaw No. 1700 and gave it first reading.", quote: `${text} | RESULT: CARRIED`,
        record: `ITEM 1 (2017-01-01): BYLAW NO. 1700 ${title}\n  MOTION: ${text} | RESULT: CARRIED | MOTION ID: 1` })).toBeNull();
    // A first reading the title contradicts does not taint the second and third readings the title prints.
    const readings = `ITEM 3 (2017-06-19): BYLAW NO. 1700 (SECOND AND THIRD READINGS)\n  MOTION: That Council give Bylaw No. 1700 first reading. | RESULT: CARRIED | MOTION ID: 3\n  MOTION: That Council give Bylaw No. 1700 second and third readings. | RESULT: CARRIED | MOTION ID: 4`;
    expect(contestedStep({ id: "x", claim: "Council gave Bylaw No. 1700 second and third readings.", quote: "That Council give Bylaw No. 1700 second and third readings. | RESULT: CARRIED", record: readings })).toBeNull();
    expect(contestedStep({ id: "x", claim: "Council gave Bylaw No. 1700 first reading.", quote: "That Council give Bylaw No. 1700 first reading. | RESULT: CARRIED", record: readings })).toContain("gives first reading to Bylaw 1700");
    // A title for another bylaw says nothing about this motion (the 2138 heading over the 2139 motion, August 21, 2023).
    expect(contestedStep({ id: "x", claim: "Council gave Bylaw No. 2139 second and third readings.", quote: "THAT Council give Bylaw No. 2139 second and third readings. | RESULT: CARRIED",
      record: `ITEM 2 (2023-08-21): BYLAW NO. 2138 "Council Procedure Bylaw, Amendment No. 2, Bylaw No. 2138, 2023". (ADOPTION)\n  MOTION: THAT Council give Bylaw No. 2139 second and third readings. | RESULT: CARRIED | MOTION ID: 2` })).toBeNull();
  });

  it("answers for every relation without asking a model, and reads a motion record and an address page's rule line the same way", async () => {
    answer(() => null);
    const verdicts = await checkCitations([
      q("Council adopted Bylaw No. 1596.", `${ADOPT_1596} | RESULT: CARRIED | MOTION ID: 7188`, { id: "supports" }),
      q("Council gave Bylaw No. 1596 first reading.", `${ADOPT_1596} | RESULT: CARRIED | MOTION ID: 7188`, { id: "contradicts", relation: "contradicts" }),
      q("Original statement: first reading. Correction: say Council adopted Bylaw No. 1596.", `${ADOPT_1596} | RESULT: CARRIED | MOTION ID: 7188`, { id: "correction", relation: "correction" }),
      { id: "read", claim: "Council adopted Bylaw No. 1596.", quote: ADOPT_1596, record: MOTION_7188, heading: MOTION_7188.split("\n")[0] },
      { id: "marked", claim: "Council adopted Bylaw No. 1596.", quote: ADOPT_1596,
        record: `RECORD motion:7188 (2015-10-19; RECORD CONFLICT, not proof of either step (the heading over this motion says FIRST READING) on Bylaw 1596, read by rule: adopted; CARRIED): "${ADOPT_1596}"` },
      { id: "clean", claim: "Council adopted Bylaw No. 1596.", quote: ADOPT_1596, record: MOTION_3683, heading: MOTION_3683.split("\n")[0] },
    ]);
    expect(Object.fromEntries(verdicts)).toEqual({ supports: "does_not_state", contradicts: "does_not_state", correction: "does_not_state", read: "does_not_state", marked: "does_not_state", clean: "states" });
    expect(judged().map((c) => c.id)).toEqual(["clean"]);
  });
});

describe("a heading for one bylaw over a motion on another (June 15, 2015, section 42125)", () => {
  // From the production census review: 9(e) "Bylaw No. 1561 (Adoption)" and 9(l) "Bylaw No. 1576, 2207 Millstream Rd
  // (First Reading)" both sit over "That Council adopt Bylaw No. 1561. Carried.", and motions 7170 and 7171 are both
  // filed under the item for Bylaw 1561 (ADOPTION). The item and meeting ids and the page wording are made up.
  const SECTION_42125 = shared.records.find((r) => r.name.startsWith("Section 42125"))!.text;
  const NINE_L = SECTION_42125.slice(SECTION_42125.indexOf("### l)"));
  const NINE_E = SECTION_42125.slice(0, SECTION_42125.indexOf("### l)")).trim();
  const ADOPT_1561 = "That Council adopt Bylaw No. 1561.";
  const june2015 = { id: 820, slug: "2015-06-15-council", title: "Regular Council", meeting_date: "2015-06-15", type: "Regular Council", municipality_id: 1, meta: {} };
  const db = () => fakeSupabase({
    ...tables(),
    meetings: [...Object.values(meetings), june2015],
    agenda_items: [
      item(7500, null, june2015, `BYLAWS e) BYLAW NO. 1561 "Langford Zoning Bylaw, Amendment No. 421, 2015" (ADOPTION)`, "Council adopted Bylaw No. 1561."),
      item(7501, null, june2015, `BYLAWS l) BYLAW NO. 1576 "Langford Zoning Bylaw, Amendment No. 430, (2207 Millstream Rd), 2015" (FIRST READING)`, "Council gave Bylaw No. 1576 first reading."),
    ],
    motions: [motion(7170, 7500, ADOPT_1561), motion(7171, 7500, ADOPT_1561)],
    documents: [{ id: 9002, meeting_id: 820, category: "Minutes" }],
    document_sections: [section(42125, 9002, SECTION_42125)],
  });
  const PAGE = `<html><head><title>Regular Council, June 15, 2015 | Open Langford</title></head><body><main><h1>Regular Council</h1>` +
    `<div data-review-entry="item-7500">Council adopted Bylaw No. 1561.</div><div data-review-entry="item-7501">Council gave Bylaw No. 1576 first reading.</div></main></body></html>`;

  it("proves no step for Bylaw 1576 on the meeting page, keeps Bylaw 1561's adoption, and says where to look", async () => {
    // The verifier quotes each item's own passage of the minutes, heading and all.
    answer((id) => supported(id === "item-7500" ? NINE_E : id === "item-7501" ? NINE_L : null));
    const result = await check(db(), "/meetings/2015-06-15-council", PAGE);
    // The blind judge never sees the 9(l) passage. Bylaw 1561's adoption under its own item is judged as before.
    expect(judged().map((c) => c.id)).toEqual(["item-7500"]);
    expect(result.flags).toEqual([]);
    expect(result.coverage).toMatch(/^Coverage incomplete: /);
    expect(result.coverage).toContain("the heading names Bylaw 1576 and the motion under it is on Bylaw 1561");
    expect(result.coverage).toContain("1 remains unverified");
    expect(result.coverage).not.toContain("disagrees with itself");
  });

  it("is refused for every relation, and only where the heading's bylaw is the statement's and the motion names another", async () => {
    const record = `ITEM 7501 (2015-06-15): BYLAWS l) BYLAW NO. 1576 (FIRST READING)\n  MINUTES OR REPORT TEXT FROM THIS MEETING (section:42125; may concern other items): ${SECTION_42125.replace(/\s+/g, " ")}`;
    const q = (claim: string, quote: string, over: Row = {}) => ({ id: "x", claim, quote, record, ...over });
    const why = "ITEM 7501 (2015-06-15): the heading names Bylaw 1576 and the motion under it is on Bylaw 1561";
    expect(otherBylawHeading(q("Council gave Bylaw No. 1576 first reading.", NINE_L))).toBe(why);
    expect(otherBylawHeading(q("Council adopted Bylaw No. 1576.", NINE_L))).toBe(why);
    expect(otherBylawHeading(q("Council adopted Bylaw No. 1576.", SECTION_42125))).toBe(why);
    // The motion's own bylaw is untouched, under either heading: Bylaw 1561 was adopted that night.
    expect(otherBylawHeading(q("Council adopted Bylaw No. 1561.", NINE_L))).toBeNull();
    expect(otherBylawHeading(q("Council adopted Bylaw No. 1561.", SECTION_42125))).toBeNull();
    expect(contestedStep(q("Council adopted Bylaw No. 1561.", SECTION_42125))).toBeNull();
    // Not the rule's: a statement that names no step or no bylaw, and a passage whose motion does name the heading's bylaw.
    expect(otherBylawHeading(q("Bylaw No. 1576 would rezone 2207 Millstream Rd.", NINE_L))).toBeNull();
    expect(otherBylawHeading(q("Council gave the rezoning first reading.", NINE_L))).toBeNull();
    const agrees = NINE_L.replace(ADOPT_1561, "That Council give Bylaw No. 1576 first reading.");
    expect(otherBylawHeading({ id: "x", claim: "Council gave Bylaw No. 1576 first reading.", quote: agrees, record: agrees })).toBeNull();
    const both = `${NINE_L}\n\n**Moved by:** Councillor Wade  \n**Seconded:** Councillor Blackwell\n\nThat Council give Bylaw No. 1576 first reading.\n\n**Carried.**`;
    expect(otherBylawHeading({ id: "x", claim: "Council gave Bylaw No. 1576 first reading.", quote: both, record: both })).toBeNull();
    // A heading that prints no stage is not read as a heading; that passage goes to the judge as before.
    const plain = NINE_L.replace("**(First Reading)**", "");
    expect(otherBylawHeading({ id: "x", claim: "Council adopted Bylaw No. 1576.", quote: plain, record: plain })).toBeNull();

    answer(() => null);
    const verdicts = await checkCitations([
      q("Council gave Bylaw No. 1576 first reading.", NINE_L, { id: "supports" }),
      q("Council has not given Bylaw No. 1576 a reading.", NINE_L, { id: "contradicts", relation: "contradicts" }),
      q("Original statement: Bylaw No. 1576 had first reading. Correction: say Council adopted Bylaw No. 1576.", NINE_L, { id: "correction", relation: "correction" }),
      // The motion alone, without its heading: a passage about another bylaw (the rule from #143).
      q("Council gave Bylaw No. 1576 first reading.", `${ADOPT_1561}\n\n**Carried.**`, { id: "bare", subject: "Council gave Bylaw No. 1576 first reading." }),
      q("Council adopted Bylaw No. 1561.", NINE_L, { id: "the motion's bylaw" }),
    ]);
    expect(Object.fromEntries(verdicts)).toEqual({ supports: "does_not_state", contradicts: "does_not_state", correction: "does_not_state", bare: "does_not_state", "the motion's bylaw": "states" });
    expect(judged().map((c) => c.id)).toEqual(["the motion's bylaw"]);
    // Nor is the passage a kept decision for a statement on the topic of Bylaw 1576 when a search misses.
    expect(carriedDecision({ id: "x", claim: "Where it stands: At first reading.", quote: NINE_L, record }, ["Bylaw 1576"])).toBe(false);
  });
});

describe("two motions on different bylaws filed under one agenda item (July 18, 2022, item 3236)", () => {
  // From the production census review: item 3235 (the stormwater Bylaw 2022) holds no motion; item 3236 (Bylaw 2025
  // amending Bylaw 2021) holds motion 8283, which rescinds and re-reads Bylaw 2022, and motion 8288, which gives
  // Bylaw 2025 three readings. Both carried. The ids and the filing are the review's; the titles, the motions'
  // wording, the meeting id and the page wording are made up.
  const RESCIND_2022 = "That Council rescind first, second and third readings of Bylaw No. 2022; AND THAT Council give Bylaw No. 2022 first, second and third readings as amended.";
  const READINGS_2025 = "That Council give Bylaw No. 2025 first, second and third readings.";
  const M8283 = `${RESCIND_2022} | RESULT: CARRIED`;
  const M8288 = `${READINGS_2025} | RESULT: CARRIED`;
  const TITLE_2025 = `BYLAWS 13.3 BYLAW NO. 2025 "Road Regulation Bylaw No. 2021, Amendment No. 1, Bylaw No. 2025, 2022" (FIRST, SECOND AND THIRD READINGS)`;
  const SAYS_2025 = "Council gave Bylaw No. 2025 first, second and third readings.";
  const SAYS_2022 = "Council rescinded the readings of Bylaw No. 2022 and gave it first, second and third readings again.";
  const july2022 = { id: 700, slug: "2022-07-18-council", title: "Regular Council", meeting_date: "2022-07-18", type: "Regular Council", municipality_id: 1, meta: {} };
  const road = { id: 2025, slug: "road-regulation-amendment-bylaw-2025", municipality_id: 1, title: "Road Regulation Bylaw amendment (Bylaw No. 2025)", identifier: "Bylaw 2025", status: "Active", merged_into: null,
    plain_english_summary: "", meta: { status_line: "At third reading." } };
  const db = (summary: string) => fakeSupabase({
    ...tables(),
    matters: [...matters, road],
    meetings: [...Object.values(meetings), july2022],
    agenda_items: [
      item(3235, null, july2022, `BYLAWS 13.2 BYLAW NO. 2022 "Stormwater Utility Bylaw No. 2022, 2022" (FIRST, SECOND AND THIRD READINGS)`),
      item(3236, 2025, july2022, TITLE_2025, summary),
    ],
    motions: [motion(8283, 3236, RESCIND_2022), motion(8288, 3236, READINGS_2025)],
    documents: [], document_sections: [],
  });
  const meetingPage = (summary: string) => `<html><head><title>Regular Council, July 18, 2022 | Open Langford</title></head><body><main><h1>Regular Council</h1>` +
    `<div data-review-entry="item-3236">${summary}</div></main></body></html>`;
  const onMeeting = async (summary: string, source: string) => {
    answer((id) => (id === "item-3236" ? supported(source) : null));
    return check(db(summary), "/meetings/2022-07-18-council", meetingPage(summary));
  };

  it("does not let either motion prove a step on the other's bylaw on the meeting page, whichever the verifier quotes", async () => {
    // A statement about Bylaw 2025 quoted to the motion on Bylaw 2022: decided by rule, never shown to the judge.
    let result = await onMeeting(SAYS_2025, M8283);
    expect(judged()).toEqual([]);
    expect(result.flags).toEqual([]);
    expect(result.coverage).toMatch(/^Coverage incomplete: .*1 remains unverified/);
    // The reverse: a statement about Bylaw 2022 quoted to the motion on Bylaw 2025.
    result = await onMeeting(SAYS_2022, M8288);
    expect(judged()).toEqual([]);
    expect(result.coverage).toMatch(/^Coverage incomplete: .*1 remains unverified/);
    // Each motion is still judged for its own bylaw, though the item's title names only Bylaw 2025.
    result = await onMeeting(SAYS_2025, M8288);
    expect(judged().map((c) => [c.id, c.passage])).toEqual([["item-3236", M8288]]);
    expect(result.coverage).toBeNull();
    result = await onMeeting(SAYS_2022, M8283);
    expect(judged().map((c) => [c.id, c.passage])).toEqual([["item-3236", M8283]]);
    expect(result.coverage).toBeNull();
  });

  it("holds a search's citation to the same rule on the topic page: no support, no contradiction, no fix from the other motion", async () => {
    const page = topicPage(road, line(3236, "Council gave Bylaw No. 2025 three readings", "", [[8288, READINGS_2025]]));
    const path = "/matters/road-regulation-amendment-bylaw-2025";
    const record = (id: number, text: string) => `Motion at Regular Council (2022-07-18), agenda item 3236: ${TITLE_2025}\n${text}\nRESULT: CARRIED`;
    // The verifier leaves the headline without a quote; the search "contradicts" it with the motion on Bylaw 2022.
    answer((id) => id === "line-3236" ? { verdict: "contradicted", source: M8283, fix: "Say Council rescinded the readings of Bylaw No. 2025." }
      : id === "decision-8288" ? supported(M8288) : null);
    research.mockImplementation(async (_db, question) => String(question).includes("Timeline line for item 3236")
      ? { verdict: "contradicted", quote: RESCIND_2022, ref: "motion:8283", explanation: "Council rescinded the readings." } : null);
    readRecord.mockImplementation(async (_db, ref) => ref === "motion:8283" ? record(8283, RESCIND_2022) : "");
    let result = await check(db(""), path, page);
    expect(readRecord).toHaveBeenCalledWith(expect.anything(), "motion:8283");
    // Only the motion's own decision row reaches the judge. The headline's citation and its fix never do.
    expect(judged().map((c) => c.id)).toEqual(["decision-8288"]);
    expect(result.flags).toEqual([]);
    expect(result.coverage).toMatch(/^Coverage incomplete: /);
    // The search comes back with the motion that is on Bylaw 2025: that one goes to the judge.
    answer((id) => id === "line-3236" ? { verdict: "not_in_record", source: null } : id === "decision-8288" ? supported(M8288) : null);
    research.mockImplementation(async (_db, question) => String(question).includes("Timeline line for item 3236")
      ? { verdict: "supported", quote: READINGS_2025, ref: "motion:8288", explanation: "Council gave the readings." } : null);
    readRecord.mockImplementation(async (_db, ref) => ref === "motion:8288" ? record(8288, READINGS_2025) : "");
    result = await check(db(""), path, page);
    expect(judged()).toContainEqual(expect.objectContaining({ id: "line-3236", relation: "supports", passage: READINGS_2025 }));
    expect(result.flags).toEqual([]);
  });

  it("reads the passage's own words before the item's title, in both directions and for every relation", async () => {
    const record = `ITEM 3236 (2022-07-18): ${TITLE_2025}\n  MOTION: ${M8283} | MOTION ID: 8283\n  MOTION: ${M8288} | MOTION ID: 8288`;
    const q = (subject: string, quote: string, over: Row = {}) => ({ id: "x", claim: `Summary of item 3236: ${subject}`, subject, quote, record, ...over });
    expect(differentFile(q(SAYS_2025, M8283))).toBe("the statement is about Bylaw 2025 and the passage is about 2022");
    expect(differentFile(q(SAYS_2022, M8288))).toBe("the statement is about Bylaw 2022 and the passage is about 2025");
    // The title naming Bylaw 2025 does not lend its number to the motion on Bylaw 2022, with or without the result.
    expect(differentFile(q(SAYS_2025, RESCIND_2022))).not.toBeNull();
    // Each motion for its own bylaw, and a statement that names no bylaw: not the rule's.
    expect(differentFile(q(SAYS_2025, M8288))).toBeNull();
    expect(differentFile(q(SAYS_2022, M8283))).toBeNull();
    expect(differentFile(q("Council gave the road bylaw three readings.", M8283))).toBeNull();
    // A kept decision needs the statement's own bylaw too: neither motion is one for the other's.
    expect(carriedDecision(q("Bylaw No. 2025 has had no readings.", M8283), ["Bylaw 2025"])).toBe(false);
    expect(carriedDecision(q("Bylaw No. 2022 has had no readings.", M8288), ["Bylaw 2025"])).toBe(false);
    answer(() => null);
    const verdicts = await checkCitations([
      q(SAYS_2025, M8283, { id: "supports" }),
      q("Bylaw No. 2025 has had no readings.", M8283, { id: "contradicts", relation: "contradicts" }),
      q("Bylaw No. 2025 has had no readings.", M8283, { id: "correction", relation: "correction", claim: "Original statement: Bylaw No. 2025 has had no readings. Correction: say it had three readings." }),
      q(SAYS_2022, M8288, { id: "reverse" }),
      q(SAYS_2025, M8288, { id: "own" }),
    ]);
    expect(Object.fromEntries(verdicts)).toEqual({ supports: "does_not_state", contradicts: "does_not_state", correction: "does_not_state", reverse: "does_not_state", own: "states" });
    expect(judged().map((c) => c.id)).toEqual(["own"]);
  });
});

describe("the chronology of a topic (the Studio check's events)", () => {
  it("drops an event that rests on the contested motion and keeps the later adoption", async () => {
    const input = (await claimsAndRecords(fakeSupabase(tables()), "/matters/bylaw-1596-734-latoria-rd"))!;
    // A motion found by the bylaw's number at another item carries that item's title, so the rule can read it there too.
    const crossFiled = crossFiledEvidence(["Bylaw 1597"], [{ ref: "motion:7189", date: "2015-10-19", text: ADOPT_1597, result: "CARRIED", title: `${TITLE_1597} (FIRST READING)` }]);
    expect(crossFiled.text).toContain(`Its agenda item: ${TITLE_1597} (FIRST READING)`);
    const records = input.records + "\n\n" + crossFiled.text;
    json.mockReset().mockImplementation(async (call: Row) => call.schemaName === "matter_outcomes" ? { data: { events: [
      { ref: "ITEM 7000", date: "2015-10-19", outcome: "adopted", fact: "Council adopted Bylaw No. 1596.", quote: `${ADOPT_1596} | RESULT: CARRIED` },
      { ref: "ITEM 7000", date: "2015-10-19", outcome: "directed", fact: "Council directed staff to schedule a public hearing for Bylaw No. 1596.", quote: `${HEARING} | RESULT: CARRIED` },
      { ref: "MOTION 7189", date: "2015-10-19", outcome: "adopted", fact: "Council adopted Bylaw No. 1597.", quote: `${ADOPT_1597} | RESULT: CARRIED` },
      { ref: "ITEM 7400", date: "2016-05-16", outcome: "adopted", fact: "Council adopted Bylaw No. 1596.", quote: `${ADOPT_1596} | RESULT: CARRIED` },
    ] } } : { data: { verdicts: (JSON.parse(call.prompt.slice(call.prompt.indexOf("CASES\n") + 6)) as { id: string }[]).map((c) => ({ id: c.id, verdict: "states" })) } });
    const partial = vi.fn();
    const events = await extractEvents(records, partial);
    expect(events.map((e) => `${e.ref} ${e.outcome}`)).toEqual(["ITEM 7000 directed", "ITEM 7400 adopted"]);
    expect(partial).toHaveBeenCalled();
  });
});

describe("a carried vote the verifier was given, when the follow-up search finds nothing (Bylaw 1891, section 11654)", () => {
  const PATH = "/matters/road-closure-bylaw-1891";
  const CARRIED = `${ADOPT_1891} CARRIED.`;
  const stale = { verdict: "contradicted", source: CARRIED, reason: "The minutes of June 29, 2020 record the adoption.", fix: "Rewrite the status to say Council adopted Bylaw 1891 on June 29, 2020." };
  const honest = (over: Record<string, Row>) => (id: string) => over[id] ?? supported(id === "line-2486" ? CARRIED : id === "line-6206" ? `${READINGS_1891} | RESULT: CARRIED` : null);

  it("keeps the verifier's own exact citation: the stale status is flagged from the unattached minutes", async () => {
    answer(honest({ status: stale }));
    const result = await check(fakeSupabase(tables()), PATH, CLOSURE);
    // The adoption has no motion row; the verifier read it in the minutes of the item's meeting.
    const prompt: string = json.mock.calls.map((c) => c[0]).find((c) => c.schemaName === "page_verify").prompt;
    expect(prompt).toContain("ITEM 2486 (2020-06-29)");
    expect(prompt).toContain(`MINUTES OR REPORT TEXT FROM THIS MEETING (section:11654; may concern other items): ${SECTION_11654.replace(/\s+/g, " ")}`);
    // The search was tried and found nothing.
    expect(research).toHaveBeenCalled();
    expect(readRecord).not.toHaveBeenCalled();
    // The passage is put to the blind judge as a contradiction and as the ground for the fix, and the flag cites it.
    expect(judged()).toEqual(expect.arrayContaining([expect.objectContaining({ id: "status", relation: "contradicts", passage: CARRIED }), expect.objectContaining({ id: "status:fix", relation: "correction" })]));
    expect(result.flags).toHaveLength(1);
    expect(result.flags[0]).toMatchObject({ key: null, problem: "unsupported", excerpt: "Where it stands: One step from final approval.", fix: stale.fix,
      reason: expect.stringContaining(`“${CARRIED}” (section:11654)`), research: { verdict: "contradicted", quote: CARRIED, ref: "section:11654", verified: true } });
    expect(result.coverage).toBe("Coverage checked: 2 entries compared with the available records.");
  });

  it("proves the adoption row from the same minutes without a search", async () => {
    answer(honest({ status: supported(null) }));
    await check(fakeSupabase(tables()), PATH, CLOSURE);
    expect(judged()).toContainEqual(expect.objectContaining({ id: "line-2486", relation: "supports", passage: CARRIED }));
    expect(research.mock.calls.map((c) => String(c[1])).some((question) => question.includes("item 2486"))).toBe(false);
    expect(citationRef({ id: "x", claim: "", quote: CARRIED, record: (await claimsAndRecords(fakeSupabase(tables()), PATH))!.records })).toBe("section:11654");
  });

  it("does not keep a citation that is not in the records, is a paraphrase, or comes from a record that disagrees with itself", async () => {
    for (const source of ["That Council adopt Bylaw No. 1891 on June 29, 2020. CARRIED.", "Council adopted the bylaw … CARRIED.", null]) {
      answer(honest({ status: { ...stale, source } }));
      const result = await check(fakeSupabase(tables()), PATH, CLOSURE);
      expect(result.flags).toEqual([]);
      expect(result.coverage).toContain("1 remains unverified");
    }
    // The same path on the Latoria topic: the verifier "contradicts" a first-reading status with motion 7188.
    answer((id) => id === "status" ? { verdict: "contradicted", source: `${ADOPT_1596} | RESULT: CARRIED | MOTION ID: 7188`, fix: "Say it was adopted on October 19, 2015." } : supported(null));
    const page = topicPage({ ...matters[0], meta: { status_line: "Council gave Bylaw No. 1596 first reading." } }, line(7000, "Bylaw No. 1596 came to Council"));
    const db = fakeSupabase({ ...tables(), matters: [{ ...matters[0], meta: { status_line: "Council gave Bylaw No. 1596 first reading." } }] });
    const result = await check(db, "/matters/bylaw-1596-734-latoria-rd", page);
    expect(judged().map((c) => c.id)).not.toContain("status");
    expect(result.flags).toEqual([]);
  });

  it("keeps only a carried vote on the statement's own bylaw or file, read by rule", async () => {
    const records = (await claimsAndRecords(fakeSupabase(tables()), PATH))!.records;
    const STATUS = "Where it stands: One step from final approval.";
    const kept = (quote: string, record = records, claim = STATUS, about = ["Bylaw 1891"]) => carriedDecision({ id: "x", claim, quote, record }, about);
    expect(kept(CARRIED)).toBe(true);
    expect(kept(`${READINGS_1891} | RESULT: CARRIED`)).toBe(true);
    // The words without the result, a proposal, a motion that names no bylaw, and a passage that isn't in the records.
    expect(kept(ADOPT_1891)).toBe(false);
    expect(kept("That Council consider adopting Bylaw No. 2074. | RESULT: CARRIED", "ITEM 4204 (2022-06-06): 9.5\n  MOTION: That Council consider adopting Bylaw No. 2074. | RESULT: CARRIED | MOTION ID: 8267", STATUS, ["Bylaw 2074"])).toBe(false);
    expect(kept("That Council approve the 2020 West Shore Parks and Recreation Society budget. | RESULT: CARRIED",
      "ITEM 9 (2020-01-20): Budget\n  MOTION: That Council approve the 2020 West Shore Parks and Recreation Society budget. | RESULT: CARRIED | MOTION ID: 9", STATUS, [])).toBe(false);
    expect(kept("That Council adopt Bylaw No. 1895. CARRIED.")).toBe(false);
    // A record that prints another stage over the motion is not a decision to keep.
    expect(kept(`${ADOPT_1596} | RESULT: CARRIED | MOTION ID: 7188`, (await claimsAndRecords(fakeSupabase(tables()), "/matters/bylaw-1596-734-latoria-rd"))!.records, STATUS, ["Bylaw 1596"])).toBe(false);
    // A statement tied to no bylaw or file, by its words or its topic, has nothing a decision could be matched to.
    expect(kept(CARRIED, records, STATUS, [])).toBe(false);
    // The statement's own words decide before its topic: naming Bylaw 1895, it is not met by a decision on 1891.
    expect(kept(CARRIED, records, "Council has not adopted Bylaw No. 1895.", ["Bylaw 1891"])).toBe(false);
  });

  it("does not let another carried decision in the same passage make this bylaw's step a decision", () => {
    const status = "Where it stands: One step from final approval.";
    const kept = (text: string, about = ["Bylaw 1891"]) => carriedDecision({ id: "x", claim: status, quote: text, record: `Minutes (Regular Council, 2020-06-29)\n${text}` }, about);
    const other = "MOVED BY: COUNCILLOR SZPAK SECONDED: COUNCILLOR SEATON That Council give Bylaw No. 1895 first, second and third readings. CARRIED.";
    const move = "MOVED BY: COUNCILLOR SEATON SECONDED: COUNCILLOR WADE";
    // Two motions in one quote. The carried readings of Bylaw 1895 say nothing about Bylaw 1891.
    expect(kept(other)).toBe(false);
    // Bylaw 1891 is adopted on a condition, proposed for adoption, or defeated, beside the carried readings of 1895.
    expect(kept(`${other} ${move} That Council adopt Bylaw No. 1891 subject to registration of a covenant. CARRIED.`)).toBe(false);
    expect(kept(`${other} ${move} That Council consider adopting Bylaw No. 1891. CARRIED.`)).toBe(false);
    expect(kept(`${other} ${move} That Council adopt Bylaw No. 1891. DEFEATED.`)).toBe(false);
    expect(kept(`${other} ${move} That Council adopt Bylaw No. 1891.`)).toBe(false);
    // One motion, two clauses: a carried reading of Bylaw 1891 does not carry its conditional adoption with it.
    expect(kept("That Council give Bylaw No. 1891 third reading; AND THAT Council adopt Bylaw No. 1891 subject to registration of a covenant. | RESULT: CARRIED")).toBe(false);
    // One motion naming both bylaws where only the other is adopted outright.
    expect(kept("That Council adopt Bylaw No. 1895; AND THAT Council direct staff to bring Bylaw No. 1891 forward for adoption. | RESULT: CARRIED")).toBe(false);
    // Consent to another body's bylaw is not Council's decision on it.
    expect(kept("That Council consent to the Capital Regional District Board adopting Bylaw No. 4719. | RESULT: CARRIED", ["Bylaw 4719"])).toBe(false);
    // The clean case beside another bylaw's motion is still kept: the other motion neither helps nor hurts.
    expect(kept(`${other} ${move} That Council adopt Bylaw No. 1891. CARRIED.`)).toBe(true);
    // The address page's rule line is kept only for the bylaw it says it decides.
    const line = `RECORD section:11654 (2020-06-29; DECISION on Bylaw 1891, read by rule: adopted; CARRIED): "${ADOPT_1891}"`;
    expect(carriedDecision({ id: "x", claim: status, quote: ADOPT_1891, record: line }, ["Bylaw 1891"])).toBe(true);
    expect(carriedDecision({ id: "x", claim: status, quote: ADOPT_1891, record: line }, ["DVP 17-0017"])).toBe(false);
    expect(carriedDecision({ id: "x", claim: status, quote: ADOPT_1891, record: line.replace("DECISION on", "CONDITIONAL STEP, not final until its condition is met on") }, ["Bylaw 1891"])).toBe(false);
  });

  it("leaves a search that did find something in charge", async () => {
    answer(honest({ status: stale }));
    research.mockImplementation(async (_db, question) => String(question).includes("Where it stands")
      ? { verdict: "supported", quote: "The bylaw awaits adoption.", ref: "section:77", explanation: "A later report says it awaits adoption." } : null);
    readRecord.mockResolvedValue("Staff report (Regular Council, 2020-07-06)\nThe bylaw awaits adoption.");
    const result = await check(fakeSupabase(tables()), PATH, CLOSURE);
    expect(judged().filter((c) => c.id === "status").map((c) => c.relation)).toEqual(["supports"]);
    expect(result.flags).toEqual([]);
  });
});

describe("an unattached copy cannot settle a conflict in the linked motion row", () => {
  const bare1596 = `j) BYLAW NO. 1596 MOVED BY: COUNCILLOR A SECONDED: COUNCILLOR B ${ADOPT_1596} CARRIED.`;
  const bare1608 = `l) BYLAW NO. 1608 MOVED BY: COUNCILLOR A SECONDED: COUNCILLOR B ${READINGS_1608} CARRIED.`;
  const setup = () => {
    const t = tables();
    // Fable's regression fixture: the minutes print no stage of their own.
    // Only the actual agenda title versus its motion row shows the conflict.
    t.document_sections[0] = section(42150, 9001, `${bare1596}\n${bare1608}`);
    // A second item cites the same section and has no printed conflict.
    t.agenda_items.unshift(item(6999, null, meetings.oct2015, "BYLAW NO. 1596 report"));
    return fakeSupabase(t);
  };

  it("rejects exactly the conflicting step from the real item reader and selector index, with a neutral minutes heading", async () => {
    const { itemRecords } = await import("../../app/services/page-verify.server");
    const { citedPassages } = await import("../../app/services/property-passages.server");
    type Passage = import("../../app/services/property-passages.server").Passage;
    const db = setup();
    const own = new Map<string, Passage>();
    const shared = new Map<string, Passage>();
    const clean = new Map<string, Passage>();
    const later1596 = new Map<string, Passage>();
    const rec = await itemRecords(db, [7000]);
    const aliasRecord = await itemRecords(db, [6999,7000]);
    expect(aliasRecord.text).toContain("the same text as given under ITEM 6999");
    await itemRecords(db, [7000], own);
    await itemRecords(db, [6999], shared);
    await itemRecords(db, [2486], clean);
    await itemRecords(db, [7400], later1596);
    const selected = citedPassages(new Map([["contested", own], ["shared", shared], ["later",clean]]), undefined, ["section:42150/1"]);
    expect(selected).toHaveLength(1);
    expect(selected[0].heading).toContain("Unattached minutes");
    expect(selected[0].heading).not.toContain("FIRST READING");
    const claim = "Council adopted Bylaw No. 1596.";
    expect(contestedStep({id:"quote",claim,quote:`${ADOPT_1596} CARRIED.`,record:rec.text})).toContain("adopts Bylaw 1596");
    answer(() => null);
    const result = await checkCitations([
      {id:"quote",claim,quote:`${ADOPT_1596} CARRIED.`,record:rec.text},
      {id:"alias-quote",claim,quote:`${ADOPT_1596} CARRIED.`,record:aliasRecord.text},
      {id:"indexed",claim,quote:null,record:"",relation:"supports",parts:selected},
      {id:"shared-context",claim,quote:null,record:"",relation:"supports",
        parts:citedPassages(new Map([["contested",own],["shared",shared]]),"shared",["section:42150/1"])},
      {id:"unrelated",claim:"Council gave Bylaw No. 1608 second and third readings.",quote:null,record:"",relation:"supports",
        parts:citedPassages(new Map([["contested",own]]),undefined,["section:42150/2"])},
      {id:"later",claim:"Council adopted Bylaw No. 1891.",quote:null,record:"",relation:"supports",
        parts:citedPassages(new Map([["later",clean]]),undefined,["section:11654/1"])},
      {id:"later-1596",claim:"Council adopted Bylaw No. 1596 on May 16, 2016.",quote:null,record:"",relation:"supports",
        parts:citedPassages(new Map([["old",own],["later",later1596]]),undefined,["motion:3683"])},
    ]);
    expect(Object.fromEntries(result)).toEqual({quote:"does_not_state","alias-quote":"does_not_state",indexed:"does_not_state","shared-context":"does_not_state",unrelated:"states",later:"states","later-1596":"states"});
    expect(judged().map(q=>q.id)).toEqual(["unrelated","later","later-1596"]);
  });

  it("does not let a research read of the same bare minutes settle the agenda's disputed step", async () => {
    answer(id => id === "line-7000" ? supported(`${ADOPT_1596} CARRIED.`) : null);
    research.mockResolvedValue({verdict:"supported",quote:`${ADOPT_1596} CARRIED.`,ref:"section:42150",explanation:"The minutes repeat the motion."});
    readRecord.mockResolvedValue("Unattached minutes (2015-10-19)\n"+bare1596);
    const result = await check(setup(), "/matters/bylaw-1596-734-latoria-rd", LATORIA);
    expect(judged().map(q=>q.id)).not.toContain("line-7000");
    expect(result.coverage).toContain("The record disagrees with itself");
  });
});
