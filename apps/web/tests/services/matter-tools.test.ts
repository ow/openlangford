import { createClient } from "@supabase/supabase-js";
import { describe, it, expect } from "vitest";
import { createMatterTools, rankRecordHits, transcriptFigureCalls } from "../../app/services/matter-tools.server";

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
      { table: "document_sections", data: [{ id: 9346 }], count: 13 },
      meeting,
      {
        data: [{ id: 2026 }],
        count: 29,
      },
    );
    const tools = await f.tools();
    const first: any = await tools.call("meeting_outline", { meeting: "meeting:130" });
    expect(first.next).toBe("25");
    const last: any = await tools.call("meeting_outline", { meeting: "meeting:130", cursor: first.next });
    expect(last.next).toBeNull();
    expect(last.rows[0].ref).toBe("item:2026");
    expect(last.unattached).toEqual([]);
    expect(last.totals).toEqual({ items: 29, unattached: 13 });
    expect(f.requests.filter((r) => r.pathname.endsWith("/document_sections"))).toHaveLength(1);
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
