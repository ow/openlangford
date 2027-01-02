import { createClient } from "@supabase/supabase-js";
import { describe, it, expect } from "vitest";
import { createMatterTools, rankRecordHits, RecordsUnavailable, transcriptFigureCalls } from "../../app/services/matter-tools.server";

function fixture(...results: { data: unknown; count?: number; table?: string }[]) {
  const requests: URL[] = [];
  const db = createClient("https://test.supabase.co", "key", {
    global: {
      fetch: async (input) => {
        const url = new URL(String(input));
        requests.push(url);
        // Independent PostgREST requests can reach fetch in either order.
        const index = results.findIndex((r) => r.table && url.pathname.endsWith("/" + r.table));
        const r = (index < 0 ? results.shift() : results.splice(index, 1)[0]) ?? { data: [] };
        return Response.json(r.data, { headers: r.count !== undefined ? { "content-range": "0-0/" + r.count } : {} });
      },
    },
  });
  return { requests, tools: () => createMatterTools(db, 1) };
}
const own = { data: { id: 1, municipality_id: 1, title: "Application" } };
describe("matter tools", () => {
  it("continues a 29-item outline without asking for rows 25–49 of only 13 loose sections", async () => {
    const meeting = { data: { id: 130, meeting_date: "2017-11-06" } };
    const f = fixture(
      own,
      meeting,
      { table: "agenda_items", data: [{ id: 2022 }], count: 29 },
      { table: "documents", data: [{ id: 77, title: "Regular Council Minutes", meeting_id: 130, category: "Minutes" }] },
      { table: "document_sections", data: [{ id: 9346, document_id: 77 }], count: 13 },
      meeting,
      {
        data: [{ id: 2026 }],
        count: 29,
      },
    );
    const tools = await f.tools();
    const first: any = await tools.call("meeting_outline", { meeting: "meeting:130" });
    expect(first.next).toBe("25");
    // The unfiled minutes are asked for by the meeting's own minutes documents: no join for the database to walk
    // the whole table on, and the document's details are put back on each row.
    expect(first.unattached).toEqual([{ id: 9346, document_id: 77, documents: { title: "Regular Council Minutes", meeting_id: 130, category: "Minutes" }, ref: "section:9346", document_ref: "document:77" }]);
    const asked = f.requests.find((r) => r.pathname.endsWith("/document_sections"))!;
    expect(asked.searchParams.get("document_id")).toBe("in.(77)");
    expect(asked.searchParams.get("select")).toBe("id,document_id,section_title");
    expect(f.requests.find((r) => r.pathname.endsWith("/documents"))!.searchParams.get("meeting_id")).toBe("eq.130");
    const last: any = await tools.call("meeting_outline", { meeting: "meeting:130", cursor: first.next });
    expect(last.next).toBeNull();
    expect(last.rows[0].ref).toBe("item:2026");
    expect(last.unattached).toEqual([]);
    expect(last.totals).toEqual({ items: 29, unattached: 13 });
    expect(f.requests.filter((r) => r.pathname.endsWith("/document_sections"))).toHaveLength(1);
  });
  it("asks no section query for a meeting without minutes, and asks once more when the database does not answer in time", async () => {
    const meeting = { data: { id: 131, meeting_date: "2012-01-16" } };
    const none = fixture(own, meeting, { table: "agenda_items", data: [{ id: 10430 }], count: 1 }, { table: "documents", data: [] });
    const bare: any = await (await none.tools()).call("meeting_outline", { meeting: "meeting:131" });
    expect(bare.unattached).toEqual([]);
    expect(bare.totals).toEqual({ items: 1, unattached: 0 });
    expect(none.requests.some((r) => r.pathname.endsWith("/document_sections"))).toBe(false);
    // A statement timeout on the first try, an answer on the second: the caller sees the answer.
    const timeout = { code: "57014", message: "canceling statement due to statement timeout" };
    let tries = 0;
    const db = createClient("https://test.supabase.co", "key", { global: { fetch: async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/matters")) return Response.json(own.data);
      if (url.pathname.endsWith("/meetings")) return Response.json(meeting.data);
      if (url.pathname.endsWith("/documents")) return Response.json([{ id: 78, title: "Minutes", meeting_id: 131, category: "Minutes" }]);
      if (url.pathname.endsWith("/document_sections")) return ++tries === 1 ? Response.json(timeout, { status: 500 }) : Response.json([{ id: 40451, document_id: 78 }], { headers: { "content-range": "0-0/1" } });
      return Response.json([{ id: 10430 }], { headers: { "content-range": "0-0/1" } });
    } } });
    const again: any = await (await createMatterTools(db, 1)).call("meeting_outline", { meeting: "meeting:131" });
    expect(again.unattached.map((s: any) => s.ref)).toEqual(["section:40451"]);
    expect(tries).toBe(2);
    // Unanswered twice: the failure is named for what it is, not as a bad request.
    const down = createClient("https://test.supabase.co", "key", { global: { fetch: async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/matters")) return Response.json(own.data);
      if (url.pathname.endsWith("/meetings")) return Response.json(meeting.data);
      return Response.json(timeout, { status: 500 });
    } } });
    await expect((await createMatterTools(down, 1)).call("meeting_outline", { meeting: "meeting:131" })).rejects.toBeInstanceOf(RecordsUnavailable);
  });
  it("continues a topic whose public links outlast its items", async () => {
    const f = fixture(
      own,
      own,
      { table: "agenda_items", data: [], count: 0 },
      { table: "matter_links", data: [{ agenda_item_id: 1 }], count: 26 },
      own,
      {
        data: [{ related_matter_id: 7 }],
        count: 26,
      },
    );
    const tools = await f.tools();
    const first: any = await tools.call("topic", { topic: "topic:1" });
    const last: any = await tools.call("topic", { topic: "topic:1", cursor: first.next });
    expect(last.links[0].ref).toBe("topic:7");
    expect(last.rows).toEqual([]);
    expect(last.totals).toEqual({ items: 0, links: 26 });
    expect(f.requests.filter((r) => r.pathname.endsWith("/agenda_items"))).toHaveLength(1);
  });
  it("does not turn dates or ids into city-wide searches, and bounds the figure pass", async () => {
    expect(transcriptFigureCalls("Bylaw No. 2070, April 19, 2022 at 123 Main", [230])).toEqual([]);
    expect(transcriptFigureCalls("2.95%", [])).toEqual([]);
    const calls = transcriptFigureCalls("$28,000 and 2.95% (2.95 per cent), 6 percent, 4%", [158, 230, 230]);
    expect(calls.map((c) => c.args.query)).toEqual(["28000", "2.95", "6"]);
    const f = fixture(own, {
      data: [
        {
          meeting_id: 230,
          start_time: 2519.64,
          meetings: { meeting_date: "2022-04-19" },
          text_content: "Just for clarification, it's 2.95%.",
        },
      ],
    });
    const tools = await f.tools();
    const r: any = await tools.call("search", calls[1].args);
    expect(r.rows[0].ref).toBe("transcript:230:2519.64");
    expect(r.note).toContain("not proof of identity");
    expect(f.requests).toHaveLength(2);
    const req = f.requests[1];
    expect(req.pathname).toMatch(/transcript_segments$/);
    expect(req.searchParams.get("meeting_id")).toBe("in.(158,230)");
    expect(req.searchParams.get("meetings.municipality_id")).toBe("eq.1");
    expect(req.searchParams.get("limit")).toBe("4");
    await expect(tools.call("search", { ...calls[1].args, filedMeetings: [] })).rejects.toThrow("filed transcript");
  });
  it("gives the investigator previews but not duplicate full motion texts meant for the quick pass", async () => {
    const row = {
      data: [
        {
          id: 5,
          text_content: "Bylaw 2070 " + "a".repeat(900),
          result: "CARRIED",
          meetings: { meeting_date: "2022-04-19" },
        },
      ],
    };
    const tools = await fixture(own, row, row).tools();
    const request = { identifier: "2070", kinds: ["motions"] };
    const preview: any = await tools.call("history", request);
    const full: any = await tools.call("history", { ...request, includeMotionText: true });
    expect(preview.rows[0].motionText).toBeUndefined();
    expect(preview.rows[0].preview.length).toBe(500);
    expect(full.rows[0].motionText).toBe(row.data[0].text_content);
  });
  it("does not inject an entire imported PDF when a single section is very large", async () => {
    const f = fixture(own, {
      data: [{ id: 91, document_id: 14, section_title: "Minutes", section_text: "a".repeat(100000) }],
      count: 2,
    });
    const page: any = await (await f.tools()).call("read", { ref: "document:14" });
    expect(page.text).toHaveLength(24000);
    expect(page).toMatchObject({
      next: "1",
      section_ref: "section:91",
      incomplete: true,
      note: expect.stringContaining("character cursors"),
    });
  });
  it("emits navigable document, section and timed transcript refs from real reads", async () => {
    const section = {
      data: [{ id: 91, document_id: 14, section_title: "Minutes", section_text: "Council voted." }],
      count: 1,
    };
    const f = fixture(
      own,
      // A meeting's minutes are found by their documents first, then read by document.
      { table: "documents", data: [{ id: 14, title: "Minutes", meeting_id: 1, category: "Minutes" }] },
      section,
      { data: { id: 9 } },
      { data: { id: 9, meeting_id: 1, item_order: "6", discussion_start_time: 20.2, discussion_end_time: 25.4 } },
      { data: [] },
      { data: [] },
      section,
    );
    const tools = await f.tools();
    expect(await tools.call("read", { ref: "minutes:1" })).toMatchObject({
      document_ref: "document:14",
      section_ref: "section:91",
    });
    expect(await tools.call("read", { ref: "item:9", part: "minutes" })).toMatchObject({
      document_ref: "document:14",
      section_ref: "section:91",
      transcript_window_ref: "transcript:1@20.2-25.4",
    });
    const read = f.requests.find((r) => r.pathname.endsWith("/document_sections"))!;
    expect(read.searchParams.get("document_id")).toBe("in.(14)");
    expect(read.searchParams.has("documents.meeting_id")).toBe(false);
  });
  it("proves which agenda item a quoted decision is under from the meeting's motions, and never from where the minutes are filed", async () => {
    // One section for the whole heading, filed under its first item, holding two adjacent votes.
    const section = { agenda_item_id: 4101, section_title: "10. BYLAWS", documents: { meeting_id: 12 },
      section_text: "That Council adopt Bylaw No. 4011.\nCARRIED\nTHAT Council adopt Bylaw No. 4027.\nCARRIED" };
    const motions = [{ id: 41, agenda_item_id: 4101, text_content: "That Council adopt Bylaw No. 4011." }, { id: 42, agenda_item_id: 4102, text_content: "THAT Council adopt Bylaw No. 4027." }];
    const f = fixture(own, { table: "document_sections", data: section }, { table: "motions", data: motions }, { table: "document_sections", data: section }, { table: "motions", data: motions });
    const tools = await f.tools();
    expect(await tools.call("cited_item", { ref: "section:95", quote: "THAT Council adopt Bylaw No. 4027.\nCARRIED" })).toEqual({
      tool: "cited_item", item: "item:4102", proof: "The quoted minutes hold the motion recorded under this item (motion:42)." });
    // The heading touches no motion. The filing under the first item is not proof: it answers that it cannot tell.
    expect(await tools.call("cited_item", { ref: "section:95", quote: "10. BYLAWS" })).toEqual({
      tool: "cited_item", item: null, unsure: expect.stringContaining("also holds another agenda item's motion") });
    expect(f.requests.every((r) => r.pathname.startsWith("/rest/v1/"))).toBe(true);
  });
  it("ranks specific record titles ahead of incidental references", () => {
    const hits = [
      { ref: "a", kind: "motion", title: "Other", preview: "Scafe Road mention", date: null },
      { ref: "b", kind: "item", title: "Scafe Road", preview: "Rezoning", date: null },
    ];
    expect(rankRecordHits(hits, "Scafe Road")[0].ref).toBe("b");
  });
  it("shows stable result totals and paging for meetings", async () => {
    const f = fixture(own, { data: [{ id: 2, title: "Council" }], count: 51 });
    const r: any = await (await f.tools()).call("meetings", { from: "2025-01-01", to: "2025-12-31", cursor: "25" });
    expect(r.next).toBe("50");
    expect(r.total).toBe(51);
    expect(f.requests[1].searchParams.get("municipality_id")).toBe("eq.1");
  });
  it("searches the exact history across meetings and accepts otherwise unfiled items", async () => {
    const f = fixture(own, {
      data: [
        { id: 3, title: "Bylaw No. 2194", matter_id: null, meeting_id: 2, meetings: { meeting_date: "2025-01-01" } },
        { id: 4, title: "Bylaw No. 21940", meetings: { meeting_date: "2025-01-01" } },
      ],
      count: 2,
    });
    const r: any = await (await f.tools()).call("history", { identifier: "Bylaw No. 2194", kinds: ["items"] });
    expect(r.rows.map((x: any) => x.ref)).toEqual(["item:3"]);
    expect(r.totals.items).toBe(2);
    expect(f.requests[1].searchParams.get("text_search")).toContain("2194");
    expect(f.requests[1].searchParams.has("matter_id")).toBe(false);
  });
  it("reads a bylaw's history as the records that name the bylaw, not every record with the same digits", async () => {
    const meetings = { meeting_date: "2011-03-07" };
    const f = fixture(own, {
      data: [
        { id: 1, text_content: "That the minutes of February 21, 2011 be adopted.", result: "CARRIED", meetings },
        { id: 2, text_content: "That Council approve $2011 for the Bylaw Enforcement vehicle.", result: "CARRIED", meetings },
        { id: 3, text_content: "That Council adopt Bylaw Nos. 2010 and 2011.", result: "CARRIED", meetings: { meeting_date: "2022-04-19" } },
        { id: 4, text_content: "That Council adopt Bylaw No. 2011.", result: "CARRIED", meetings: { meeting_date: "2022-04-19" } },
        { id: 5, text_content: "That Council give first reading to Bylaw No. 20110.", result: "CARRIED", meetings },
        // A bylaw cited with its year is that bylaw, not the one numbered like the year.
        { id: 6, text_content: "That Council adopt Zoning Bylaw No. 300, Amendment No. 5, 2011.", result: "CARRIED", meetings },
      ],
      count: 6,
    });
    const r: any = await (await f.tools()).call("history", { identifier: "Bylaw 2011", kinds: ["motions"] });
    expect(r.rows.map((x: any) => x.ref)).toEqual(["motion:3", "motion:4"]);
    // Both words go to the database, so the year's own records are not among the candidates to begin with.
    expect(f.requests[1].searchParams.get("text_search")).toBe("plfts(english).bylaw 2011");
    // An address or a file is matched as before, on its own words.
    const g = fixture(own, { data: [{ id: 9, text_content: "That Council approve the permit for 2011 Hazel Road.", result: "CARRIED", meetings }], count: 1 });
    const other: any = await (await g.tools()).call("history", { identifier: "address 2011 Hazel Road", kinds: ["motions"] });
    expect(other.rows.map((x: any) => x.ref)).toEqual(["motion:9"]);
    expect(g.requests[1].searchParams.get("text_search")).toBe("plfts(english).2011 Hazel Road");
  });
  it("takes the bylaw from the word in front of the number, however it is written, and leaves a number on its own as it was", async () => {
    const meetings = { meeting_date: "2011-03-07" };
    const rows = { data: [
      { id: 1, text_content: "That the minutes of February 21, 2011 be adopted.", result: "CARRIED", meetings },
      { id: 4, text_content: "That Council adopt Bylaw No. 2011.", result: "CARRIED", meetings: { meeting_date: "2022-04-19" } },
    ], count: 2 };
    for (const identifier of ["Bylaw 2011", "Bylaw No. 2011", "bylaw no 2011", "Bylaws 2011", "Bylaw #2011", "Bylaw Number 2011"]) {
      const f = fixture(own, rows);
      const r: any = await (await f.tools()).call("history", { identifier, kinds: ["motions"] });
      expect([identifier, r.rows.map((x: any) => x.ref)]).toEqual([identifier, ["motion:4"]]);
      expect(f.requests[1].searchParams.get("text_search")).toBe("plfts(english).bylaw 2011");
      expect(r.note).not.toContain("on its own");
    }
    // The number on its own is still every record holding it, for whatever else it is wanted for, and says what it is.
    const f = fixture(own, rows);
    const bare: any = await (await f.tools()).call("history", { identifier: "2011", kinds: ["motions"] });
    expect(bare.rows.map((x: any) => x.ref)).toEqual(["motion:1", "motion:4"]);
    expect(f.requests[1].searchParams.get("text_search")).toBe("plfts(english).2011");
    expect(bare.note).toContain('A number on its own also matches years, amounts and addresses: for a bylaw ask history for "Bylaw 2011".');
  });
  it("pages a bylaw's history from one reading of the records, to its end", async () => {
    const row = (id: number) => ({ id, text_content: `That Council give Bylaw No. 2011 reading ${id}.`, result: "CARRIED", meetings: { meeting_date: "2022-01-" + String(1 + (id % 28)).padStart(2, "0") } });
    const f = fixture(own, { data: Array.from({ length: 60 }, (_, i) => row(i + 1)), count: 60 });
    const tools = await f.tools();
    const request = { identifier: "Bylaw 2011", kinds: ["motions"] };
    const seen: string[] = [];
    let page: any = await tools.call("history", request);
    expect([page.total, page.next, page.incomplete]).toEqual([60, "25", false]);
    for (;;) {
      seen.push(...page.rows.map((x: any) => x.ref));
      if (!page.next) break;
      page = await tools.call("history", { ...request, cursor: page.next });
    }
    // Three pages, every record once, and the records were asked for once.
    expect(seen).toHaveLength(60);
    expect(new Set(seen).size).toBe(60);
    expect(f.requests.filter((r) => r.pathname.endsWith("/motions"))).toHaveLength(1);
  });
  it("reads every candidate of a long history, a page at a time, and is incomplete only past its ceiling", async () => {
    const row = (id: number) => ({ id, text_content: id % 100 ? "That Council receive the Bylaw 4411 report of staff." : "That Council adopt Bylaw No. 4410.", result: "CARRIED", meetings: { meeting_date: "2020-01-06" } });
    const rows = Array.from({ length: 450 }, (_, i) => row(i + 1));
    const f = fixture(own, { data: rows.slice(0, 200), count: 450 }, { data: rows.slice(200, 400), count: 450 }, { data: rows.slice(400), count: 450 });
    const r: any = await (await f.tools()).call("history", { identifier: "Bylaw 4410", kinds: ["motions"] });
    // The four adoptions are found wherever they fall among the 450 candidates, and nothing is left unread.
    expect(r.rows.map((x: any) => x.ref)).toEqual(["motion:100", "motion:200", "motion:300", "motion:400"]);
    expect(r.incomplete).toBe(false);
    expect(r.next).toBeNull();
    expect(f.requests.slice(1).map((u) => [u.searchParams.get("offset"), u.searchParams.get("limit")])).toEqual([["0", "200"], ["200", "200"], ["400", "200"]]);
    // More candidates than it will read: it says so.
    const many = Array.from({ length: 10 }, (_, page) => ({ data: Array.from({ length: 200 }, (_, i) => row(page * 200 + i + 1)), count: 2300 }));
    const capped: any = await (await fixture(own, ...many).tools()).call("history", { identifier: "Bylaw 4410", kinds: ["motions"] });
    expect(capped.incomplete).toBe(true);
    expect(capped.total).toBe(20);
  });
  it("rejects malformed or non-civic ref before reading", async () => {
    const f = fixture(own);
    const tools = await f.tools();
    await expect(tools.call("read", { ref: "users:1" })).rejects.toThrow("Invalid record ref");
    expect(f.requests).toHaveLength(1);
  });
  it("follows a unique date and body to the actual meeting and minutes", async () => {
    const f = fixture(
      own,
      { data: [{ id: 12 }] },
      { data: { id: 12, meeting_date: "2022-06-06" } },
      { data: [], count: 0 },
      { data: [], count: 0 },
    );
    const r: any = await (await f.tools()).call("meeting_outline", { meeting: "2022-06-06", body: "Council" });
    expect(r.ref).toBe("meeting:12");
    expect(r.minutes_ref).toBe("minutes:12");
    expect(f.requests[1].searchParams.get("municipality_id")).toBe("eq.1");
    const many = fixture(own, { data: [{ id: 12 }, { id: 13 }] });
    await expect((await many.tools()).call("meeting_outline", { meeting: "2022-06-06" })).rejects.toThrow("Ambiguous");
  });
  it("paginates all the way through a long bylaw instead of silently cutting its adoption page", async () => {
    const bylaw = { data: { id: 8, title: "Bylaw", bylaw_number: "2074", full_text: "A".repeat(120010) + "ADOPTED." } };
    const f = fixture(own, bylaw, bylaw);
    const tools = await f.tools();
    const start: any = await tools.call("read", { ref: "bylaw:8" });
    expect(start.next).toBe("24000");
    expect(start.total).toBe(120018);
    const tail: any = await tools.call("read", { ref: "bylaw:8", cursor: "120000" });
    expect(tail.text).toContain("ADOPTED.");
    expect(tail.next).toBeNull();
    expect(f.requests[2].searchParams.get("municipality_id")).toBe("eq.1");
  });
  it("doesn't quietly widen malformed requests to every record", async () => {
    const f = fixture(own);
    const tools = await f.tools();
    await expect(tools.call("read", { ref: "item:5", part: "typo" })).rejects.toThrow("Invalid item part");
    await expect(tools.call("meetings", { from: "2026-02-31", to: "2026-03-31" })).rejects.toThrow("YYYY-MM-DD");
    await expect(tools.call("search", { query: "Bylaw", kinds: ["typo"] })).rejects.toThrow("Unknown search kind");
    expect(f.requests).toHaveLength(1);
  });
});

// The pre-correction record: real ids and minutes wording for Bylaws 2074 and 1748 (shared/fixtures/legislative-decisions.json).
describe("decisions and site tools", () => {
  const bylawsSection =
    "12.13   BYLAW NO. 2068\n\n        MOVED BY: WADE\n        SECONDED: STEWART\n\n        THAT Council give Bylaw No. 2068 first reading.\n\n                    Motion CARRIED.\n\n12.14   BYlJ^W NO. 2074\n\n        MOVED BY: WADE\n        SECONDED: SEATON\n\n        THATCouncil adopt Bylaw No. 2074.\n\n                    Motion CARRIED.\n\n12.15   BYLAW NO. 2077\n\n        MOVED BY: WADE\n        SECONDED: STEWART\n\n        THAT Council give Bylaw No. 2077 second and third readings.\n\n                    Motion CARRIED.";
  const june6 = { meeting_date: "2022-06-06", municipality_id: 1 };

  it("lists the proposal and the adoption of Bylaw 2074 as separate cited claims, oldest first", async () => {
    const f = fixture(
      { data: { id: 1017, municipality_id: 1, title: "Road Closure Bylaw No. 2074", identifier: "Bylaw 2074" } },
      {
        table: "motions",
        count: 2,
        data: [
          {
            id: 8267,
            agenda_item_id: 4204,
            meeting_id: 248,
            result: "CARRIED",
            text_content: "THAT Council consider adopting Road Closure Bylaw No. 2074, 2022 (639 & 641 Strandlund Avenue).",
            meetings: june6,
            agenda_items: { matter_id: 1 },
          },
          {
            id: 8101,
            agenda_item_id: 4100,
            meeting_id: 193,
            result: "CARRIED",
            text_content: "THAT Council give Bylaw No. 2074 first, second and third readings.",
            meetings: { meeting_date: "2022-05-16", municipality_id: 1 },
            agenda_items: { matter_id: 1 },
          },
        ],
      },
      {
        table: "document_sections",
        count: 1,
        data: [{ id: 20857, agenda_item_id: null, section_text: bylawsSection, documents: { id: 3425, category: "Minutes", meeting_id: 248, meetings: june6 } }],
      },
    );
    const tools = await f.tools();
    const found: any = await tools.call("decisions", { identifier: "Bylaw No. 2074" });
    expect(found.instrument).toBe("Bylaw 2074");
    expect(found.rows.map((r: any) => [r.ref, r.date, r.kind, r.proposes, r.decided, r.filed_under_this_topic])).toEqual([
      ["motion:8101", "2022-05-16", "reading", null, true, true],
      ["motion:8267", "2022-06-06", "proposed", "adopted", false, true],
      // In the minutes only, under no agenda item: found, cited, and not treated as filed here.
      ["section:20857", "2022-06-06", "adopted", null, true, false],
    ]);
    expect(found.rows[2]).toMatchObject({ quote: "THAT Council adopt Bylaw No. 2074.", meeting: "meeting:248", item: null, result: "CARRIED" });
    // The section's other bylaws are not rows for this one.
    expect(JSON.stringify(found.rows)).not.toMatch(/2068|2077/);
    expect(found.note).toContain("not a complete history");
    expect(found.incomplete).toBe(false);
    const sections = f.requests.find((r) => r.pathname.endsWith("/document_sections"))!;
    expect(sections.searchParams.get("documents.category")).toBe("ilike.%minut%");
    expect(sections.searchParams.get("text_search")).toContain("2074");
  });

  it("asks for exactly one bylaw or file and never searches on a city-wide bylaw", async () => {
    const tools = await fixture(own).tools();
    await expect(tools.call("decisions", { identifier: "2844 Millstream" })).rejects.toThrow("one bylaw or file");
    await expect(tools.call("decisions", { identifier: "Zoning Bylaw No. 300" })).rejects.toThrow("one bylaw or file");
    await expect(tools.call("decisions", { identifier: "Bylaw 1748 and Bylaw 2074" })).rejects.toThrow("one bylaw or file");
  });

  it("marks a heading that contradicts its motion as a conflict, and consent to a CRD bylaw as consent (review of #143)", async () => {
    const sept8 = { meeting_date: "2015-09-08", municipality_id: 1 };
    const conflicted =
      'b) BYLAW NO. 1596\n"Langford Zoning Bylaw, Amendment No. 443, 2015". (FIRST READING)\n\nMOVED BY: COUNCILLOR BLACKWELL\nSECONDED: COUNCILLOR SIFERT\n\nThat Council adopt Bylaw No. 1596.\n\nCARRIED.';
    const zoning = fixture(
      { data: { id: 7, municipality_id: 1, title: "Bylaw No. 1596", identifier: "Bylaw 1596" } },
      { table: "motions", count: 0, data: [] },
      {
        table: "document_sections",
        count: 1,
        data: [{ id: 42150, agenda_item_id: null, section_text: conflicted, documents: { id: 1, category: "Minutes", meeting_id: 9, meetings: sept8 } }],
      },
    );
    const found: any = await (await zoning.tools()).call("decisions", { identifier: "Bylaw 1596" });
    expect(found.rows.map((r: any) => [r.ref, r.kind, r.decided, r.conflict])).toEqual([
      ["section:42150", "adopted", false, "the heading over this motion says FIRST READING"],
    ]);
    expect(found.note).toContain("proves neither step");

    const crd = fixture(
      { data: { id: 8, municipality_id: 1, title: "Traffic Safety Commission", identifier: null } },
      {
        table: "motions",
        count: 1,
        data: [
          {
            id: 3146,
            agenda_item_id: 1,
            meeting_id: 9,
            result: "CARRIED",
            text_content:
              'THAT Council consent to the Capital Regional District Board adopting Bylaw No. 4719, "Traffic Safety Commission Establishment Bylaw No. 1, 1990, Amendment Bylaw No. 5, 2025".',
            meetings: { meeting_date: "2025-06-16", municipality_id: 1 },
            agenda_items: { matter_id: 8 },
          },
        ],
      },
      { table: "document_sections", count: 0, data: [] },
    );
    const crdTools = await crd.tools();
    const consent: any = await crdTools.call("decisions", { identifier: "Bylaw 4719" });
    expect(consent.rows.map((r: any) => [r.ref, r.kind, r.conflict])).toEqual([["motion:3146", "consent", null]]);
    expect(consent.note).toContain("never Council adopting it");
    // "Establishment Bylaw No. 1" in the CRD bylaw's title is not a bylaw to look decisions up under.
    await expect(crdTools.call("decisions", { identifier: "Bylaw No. 1" })).rejects.toThrow("one bylaw or file");
  });

  it("holds the October 2015 rows of Bylaw 1596 as conflicts and keeps the later adoption (section 42150, motion 7188)", async () => {
    // The section text and the motion wording are the record's. The 2016 meeting, its date and the item ids are made up.
    const stored =
      "### j) Bylaw No. 1596\n\n“Langford Zoning Bylaw, Amendment No. 439, (734 Latoria Rd), 2015”.  \n**(First Reading)**\n\n**Moved by:** Councillor Blackwell  \n**Seconded:** Councillor Wade\n\nThat Council adopt Bylaw No. 1596.\n\n**Carried.**";
    const oct19 = { meeting_date: "2015-10-19", municipality_id: 1 };
    const row = (id: number, meeting_id: number, meetings: object, title: string) => ({
      id, agenda_item_id: id + 10000, meeting_id, result: "CARRIED", text_content: "That Council adopt Bylaw No. 1596.", meetings, agenda_items: { matter_id: 7, title },
    });
    const section = { table: "document_sections", count: 1, data: [{ id: 42150, agenda_item_id: null, section_text: stored, documents: { id: 1, category: "Minutes", meeting_id: 900, meetings: oct19 } }] };
    const topic = { data: { id: 7, municipality_id: 1, title: "Bylaw No. 1596", identifier: "Bylaw 1596" } };
    const f = fixture(topic, {
      table: "motions", count: 2,
      data: [row(7188, 900, oct19, "j) Bylaw No. 1596 (FIRST READING)"), row(7688, 960, { meeting_date: "2016-01-18", municipality_id: 1 }, "j) Bylaw No. 1596 (ADOPTION)")],
    }, section);
    const found: any = await (await f.tools()).call("decisions", { identifier: "Bylaw 1596" });
    expect(found.rows.map((r: any) => [r.ref, r.date, r.decided, r.conflict, r.other_adoption_dates])).toEqual([
      ["motion:7188", "2015-10-19", false, "the heading over this motion says FIRST READING", []],
      ["section:42150", "2015-10-19", false, "the heading over this motion says FIRST READING", []],
      // One clean adoption, on one date.
      ["motion:7688", "2016-01-18", true, null, []],
    ]);
    expect(f.requests.find((r) => r.pathname.endsWith("/motions"))!.searchParams.get("select")).toContain("agenda_items(matter_id,title)");

    // A motion row whose item title prints no stage still takes the conflict of the same step in that night's minutes.
    const plain = fixture(topic, { table: "motions", count: 1, data: [row(7188, 900, oct19, "BYLAWS")] }, section);
    const spread: any = await (await plain.tools()).call("decisions", { identifier: "Bylaw 1596" });
    expect(spread.rows.map((r: any) => [r.ref, r.decided, r.conflict])).toEqual([
      ["motion:7188", false, "the heading over this motion says FIRST READING (section:42150, the same step at the same meeting)"],
      ["section:42150", false, "the heading over this motion says FIRST READING"],
    ]);

    // With no heading to contradict either, two adoption dates are shown on both rows and neither is settled.
    const twice = fixture(topic, {
      table: "motions", count: 2,
      data: [row(7188, 900, oct19, "BYLAWS"), row(7688, 960, { meeting_date: "2016-01-18", municipality_id: 1 }, "BYLAWS")],
    }, { table: "document_sections", count: 0, data: [] });
    const both: any = await (await twice.tools()).call("decisions", { identifier: "Bylaw 1596" });
    expect(both.rows.map((r: any) => [r.date, r.decided, r.other_adoption_dates])).toEqual([
      ["2015-10-19", true, ["2016-01-18"]],
      ["2016-01-18", true, ["2015-10-19"]],
    ]);
    expect(both.note).toContain("the date is not settled by either row");
  });

  it("shows the other topics on a lot and on its other spelling without linking any of them", async () => {
    const f = fixture(
      // The fixture answers requests for a named table in order: the topic itself, its visibility, then the site's topics.
      { table: "matters", data: { id: 1857, municipality_id: 1, title: "Application to Rezone 2844 Millstream Avenue" } },
      { table: "matters", data: [{ id: 1857 }] },
      { table: "property_links", data: [{ property_id: 943 }] },
      { table: "properties", data: [{ id: 943, address: "2844 Millstream Avenue", civic_number: "2844", street: "Millstream Avenue" }] },
      {
        table: "properties",
        data: [
          { id: 680, address: "2844 Millstream Road", civic_number: "2844", street: "Millstream Road" },
          // A longer street name that merely starts the same way is a different street.
          { id: 999, address: "2844 Millstream Lake Road", civic_number: "2844", street: "Millstream Lake Road" },
        ],
      },
      {
        table: "property_links",
        data: [
          { property_id: 943, matter_id: 1857 },
          { property_id: 680, matter_id: 321 },
          { property_id: 680, matter_id: 2493 },
          { property_id: 680, matter_id: 2512 },
        ],
      },
      {
        table: "matters",
        data: [
          { id: 2512, title: "Temporary Use Permit TUP24-0003", identifier: "TUP 24-0003", first_seen: "2024-04-15", last_seen: "2024-04-15" },
          { id: 321, title: "BYLAW NO. 1748", identifier: "Bylaw 1748", first_seen: "2017-12-04", last_seen: "2018-02-19" },
          { id: 2493, title: "Development Variance Permit DVP23-0011", identifier: "DVP 23-0011", first_seen: "2023-09-18", last_seen: "2023-09-18" },
        ],
      },
    );
    const tools = await f.tools();
    const found: any = await tools.call("site", {});
    expect(found.lots).toEqual(["2844 Millstream Avenue"]);
    expect(found.rows.map((r: any) => [r.ref, r.identifier, r.relation, r.addresses])).toEqual([
      ["topic:321", "Bylaw 1748", "address_differs_in_street_type", ["2844 Millstream Road"]],
      ["topic:2493", "DVP 23-0011", "address_differs_in_street_type", ["2844 Millstream Road"]],
      ["topic:2512", "TUP 24-0003", "address_differs_in_street_type", ["2844 Millstream Road"]],
    ]);
    expect(found.note).toContain("Where, not what");
    expect(found.note).toContain("unconfirmed");
    // Only public, unhidden links are read, and nothing is written.
    const linkRequests = f.requests.filter((r) => r.pathname.endsWith("/property_links"));
    expect(linkRequests.every((r) => r.searchParams.get("hidden") === "eq.false")).toBe(true);
    expect(f.requests.every((r) => r.pathname.startsWith("/rest/v1/"))).toBe(true);
  });

  it("says so when a topic has no address instead of implying a clean site", async () => {
    const f = fixture({ table: "matters", ...own }, { table: "matters", data: [{ id: 1 }] }, { table: "property_links", data: [] });
    const found: any = await (await f.tools()).call("site", {});
    expect(found.rows).toEqual([]);
    expect(found.note).toContain("not evidence");
  });
});

