import { createClient } from "@supabase/supabase-js";
import { beforeEach, expect, it, vi } from "vitest";
import { quickSearch } from "~/services/quick-search.server";
import { loader } from "~/routes/api.quick-search";
import { addressKey, mentionedStreet, streetLookup } from "~/lib/street-lookup";

vi.mock("~/lib/supabase.server", () => ({
  getSupabaseAdminClient: () => client,
  getSupabasePublicClient: () => client,
}));

const requests: URL[] = [];
const records: Record<string, unknown[]> = {};
const client = createClient("https://example.supabase.co", "synthetic-key", {
  auth: { persistSession: false },
  global: { fetch: async (input) => {
    const url = new URL(String(input));
    requests.push(url);
    return Response.json(records[url.pathname.split("/").pop()!] ?? []);
  } },
});
const motion = {
  agenda_item_id: 27, text_content: "THAT council add a path from Blue Spruce Crescent to Elm Road.",
  agenda_items: { title: "Active transportation" },
  meetings: { slug: "council", meeting_date: "2025-01-02" },
};
beforeEach(() => {
  requests.length = 0;
  for (const key of Object.keys(records)) delete records[key];
  records.motions = [motion];
});

it.each(["9999 Blue Spruce Crescent", "12-9999 BLUE SPRUCE CRES.", "9999 blue spr", "Blue Spruce", "9999 Blue Spruce Cr"])(
  "suggests a real council item, never a property or direct jump, for %s", async (q) => {
    records.motions = [
      motion,
      { ...motion, text_content: "Amend the motion re: Blue Spruce Cres." },
      { ...motion, agenda_item_id: 30, agenda_items: { title: "Correspondence from a resident" } },
      { ...motion, agenda_item_id: 31, agenda_items: { category: "Public Input", title: "A resident" } },
    ];
    expect(await quickSearch(q)).toEqual([expect.objectContaining({
      type: "street", title: "Active transportation", subtitle: expect.stringContaining("Blue Spruce Crescent"),
      exact: false, href: "/meetings/council#item-27",
    })]);
    const params = requests.find((u) => u.pathname.endsWith("/motions"))!.searchParams;
    expect(params.get("text_search")).toContain("fts(english).blue <-> spr");
    expect(params.get("text_search")).not.toContain("9999");
    expect(params.get("agenda_items.meta->>hidden")).toBe("is.null");
    expect(params.get("limit")).toBe("24");
  },
);

it("prefers an existing lot, tolerates a short suffix, and skips the fallback entirely", async () => {
  records.properties = [{ id: 4, civic_number: "12", address: "12 Blue Spruce Crescent", slug: "12-blue-spruce-crescent",
    property_links: [{ matter_id: 9, matters: { last_seen: "2024-03-03" } }],
  }];
  expect(await quickSearch("12 Blue Spruce Cres.")).toMatchObject([{ type: "property", exact: true }]);
  expect(requests.some((u) => u.pathname.endsWith("/motions"))).toBe(false);
  expect(requests.find((u) => u.pathname.endsWith("/properties"))!.searchParams.get("hidden")).toBe("eq.false");
});

it("never offers empty or public-input-only lots as quick jumps", async () => {
  const lot = { id: 4, civic_number: "12", address: "12 Blue Spruce Crescent", slug: "12-blue-spruce-crescent" };
  const letter = { agenda_item_id: 4, agenda_items: { title: "Correspondence", meetings: { meeting_date: "2025-05-05" } } };
  for (const property_links of [[], [letter]]) {
    records.properties = [{ ...lot, property_links }];
    expect(await quickSearch(lot.address)).toMatchObject([{ type: "street", exact: false, id: 27 }]);
  }
});

it("doesn't jump to a different street type, longer house number or speaker's address", async () => {
  records.properties = [{ id: 4, civic_number: "12", address: "12 Blue Spruce Road", slug: "12-blue-spruce-road" }];
  records.agenda_items = [
    { related_address: "112 Blue Spruce Crescent", matters: { id: 1, title: "Subdivision" } },
    { related_address: "12 Blue Spruce Crescent", category: "Public Input", matters: { id: 2, title: "Letter" } },
  ];
  records.matters = [{ id: 1, title: "Rezoning 112 Blue Spruce Crescent" }];
  expect(await quickSearch("12 Blue Spruce Crescent")).toMatchObject([{ type: "street", exact: false, id: 27 }]);
});

it("keeps the Properties fallback street-only", async () => {
  records.properties = [{ id: 6, civic_number: "", slug: "blue-spruce-crescent", address: "Blue Spruce Crescent" }];
  const request = new Request("https://example.org/api/quick-search?street=Blue+Spruce+Cres");
  const res = await loader({ request } as Parameters<typeof loader>[0]);
  expect(await res.json()).toMatchObject({ matches: [
    { type: "street", href: "/properties/blue-spruce-crescent", exact: false },
    { type: "street", href: "/meetings/council#item-27", exact: false },
  ] });
  expect(requests).toHaveLength(2);
  const pages = requests.find((u) => u.pathname.endsWith("/properties"))!.searchParams;
  expect(pages.get("civic_number")).toBe("eq.");
  expect(pages.get("hidden")).toBe("eq.false");
});

it("rejects stems, wrong street types and prose without a street name", () => {
  expect(addressKey("  22  Elm Rd. ")).toBe("22 elm road");
  const lookup = streetLookup("12 Blue Spruce Cres.")!;
  expect(mentionedStreet("Blue Spruces Crescent; Blue Spruce Drive; Blue Spruce at the next road", lookup)).toBeNull();
  expect(mentionedStreet("Blue Spruce Road to Blue\nSpruce Cres.", lookup)).toBe("Blue Spruce Cres");
});

it.each(["parking", "How much?", "2001", "12 A & B", "Blue <-> Spruce", "June 29"])(
  "doesn't issue a street lookup for %s", async (q) => {
    await quickSearch(q);
    expect(requests.some((u) => u.pathname.endsWith("/motions"))).toBe(false);
  },
);
