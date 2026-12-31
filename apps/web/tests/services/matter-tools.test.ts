import { createClient } from "@supabase/supabase-js";
import { describe, it, expect } from "vitest";
import { createMatterTools, rankRecordHits } from "../../app/services/matter-tools.server";

function fixture(...results: { data: unknown; count?: number }[]) {
  const requests: URL[] = [];
  const db = createClient("https://test.supabase.co", "key", {
    global: {
      fetch: async (input) => {
        requests.push(new URL(String(input)));
        const r = results.shift() ?? { data: [] };
        return Response.json(r.data, { headers: r.count !== undefined ? { "content-range": "0-0/" + r.count } : {} });
      },
    },
  });
  return { requests, tools: () => createMatterTools(db, 1) };
}
const own = { data: { id: 1, municipality_id: 1, title: "Application" } };
describe("matter tools", () => {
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
