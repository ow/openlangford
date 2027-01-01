import { createClient } from "@supabase/supabase-js";
import { beforeEach, expect, it, vi } from "vitest";
import { hybridSearchAll } from "~/services/hybrid-search.server";
import { parseSearchFilters, serializeSearchFilters } from "~/lib/search-params";
import { embedQuery } from "~/services/ai/index.server";

vi.mock("~/lib/supabase.server", () => ({
  getSupabaseAdminClient: () => client,
  getSupabasePublicClient: () => client,
}));
vi.mock("~/services/ai/index.server", () => ({ embedQuery: vi.fn(async () => null) }));

function link(date: string, category = "Planning") {
  return {
    agenda_item_id: 1, matter_id: null,
    agenda_items: { category, title: "Planning report", meetings: { meeting_date: date } },
  };
}
const road = "Blue Spruce Crescent";
function page(id: number, number: string, links: unknown[]) {
  const address = number ? number + " " + road : road;
  return {
    id, address, civic_number: number, street: road,
    slug: address.toLowerCase().replaceAll(" ", "-"), property_links: links,
  };
}
const rows = [
  page(1, "", []), // Real street page supported by the visible lots.
  page(2, "12", [link("2015-04-04"), link("2026-05-02")]),
  page(3, "112", [link("2024-01-01")]),
  page(4, "14", [link("2025-03-05", "Public Input")]),
  page(5, "15", []),
  page(6, "16", [{ matter_id: 79, matters: { hidden: "staff", last_seen: "2026-09-03" } }]),
  page(7, "17", [{ matter_id: 76, matters: { last_seen: "2023-04-02" } }]),
  page(8, "18", [{ ...link("2025-01-01"), agenda_items: { hidden: "staff", meetings: { meeting_date: "2025-01-01" } } }]),
];
const requests: URL[] = [];
const client = createClient("https://example.supabase.co", "synthetic-key", {
  auth: { persistSession: false },
  global: { fetch: async (input) => {
    const url = new URL(String(input));
    requests.push(url);
    // Deliberately return all the candidates to exercise final exact/partial checks too.
    return Response.json(url.pathname.endsWith("/properties") ? rows : []);
  } },
});

beforeEach(() => {
  requests.length = 0;
  vi.clearAllMocks();
});

it("returns an exact lot in All and accepts short suffixes without finding a neighbouring number", async () => {
  expect(await hybridSearchAll("12 Blue Spruce Cres.")).toMatchObject([{
    type: "property", property_slug: "12-blue-spruce-crescent", is_street: false,
    meeting_id: null, meeting_date: "2026-05-02",
  }]);
  expect(await hybridSearchAll("9999 Blue Spruce Crescent")).toEqual([]);
  expect(await hybridSearchAll("12 Blue Spruce Way")).toEqual([]);
});

it("filters properties without an embedding and only includes visible pages with real activity", async () => {
  const result = await hybridSearchAll("Blue Spruce", { types: ["property"] });
  expect(result.map((r) => r.id)).toEqual([1, 2, 3, 7]);
  expect(result[0]).toMatchObject({ type: "property", is_street: true, property_slug: "blue-spruce-crescent" });
  expect(embedQuery).not.toHaveBeenCalled();
  expect(requests).toHaveLength(1);
  expect(requests[0].searchParams.get("hidden")).toBe("eq.false");
  expect(requests[0].searchParams.get("property_links.hidden")).toBe("eq.false");
  expect(requests[0].searchParams.get("meta->>merged_into")).toBe("is.null");
});

it("uses mentions in the requested date window and supports sorting and limiting", async () => {
  const results = await hybridSearchAll(road, {
    types: ["property"], dateFrom: "2014-01-01", dateTo: "2016-01-01",
  });
  expect(results.map((r) => [r.id, r.meeting_date])).toEqual([[1, "2015-04-04"], [2, "2015-04-04"]]);
  expect(await hybridSearchAll(road, { types: ["property"], sort: "oldest", limit: 1 })).toMatchObject([{ id: 7 }]);
});

it("round-trips Properties alongside other filters and leaves non-property queries alone", async () => {
  const params = new URLSearchParams("q=Blue&type=property&type=matter&sort=newest");
  const filters = parseSearchFilters(params);
  expect(filters.types).toEqual(["property", "matter"]);
  expect(serializeSearchFilters(filters, params).getAll("type")).toEqual(filters.types);
  await hybridSearchAll("Blue Spruce", { types: ["matter"] });
  expect(requests.some((url) => url.pathname.endsWith("/properties"))).toBe(false);
});
