import type { QueryData } from "@supabase/supabase-js";
import { isPublicInput } from "../lib/public-input";
import { addressKey, streetLookup } from "../lib/street-lookup";
import { getSupabasePublicClient } from "../lib/supabase.server";
import type { UnifiedSearchResult } from "./hybrid-search.server";

// Use the same public activity rules for typeahead and submitted results.
// Fetch dates and visibility, never the contents of submissions.
export function propertyCandidates() {
  return getSupabasePublicClient().from("properties")
    .select(`id, slug, address, civic_number, street, summary:meta->>summary,
      property_links(agenda_item_id, matter_id,
        agenda_items(title, category, hidden:meta->>hidden, meetings(meeting_date)),
        matters(first_seen, last_seen, merged_into, hidden:meta->>hidden))`)
    .eq("hidden", false).eq("property_links.hidden", false)
    .is("meta->>merged_into", null);
}

type Candidate = QueryData<ReturnType<typeof propertyCandidates>>[number];

export function activityDates(row: Candidate) {
  return row.property_links.flatMap((link) => {
    const item = link.agenda_items;
    const matter = link.matters;
    if (link.matter_id && (!matter || matter.hidden || matter.merged_into)) return [];
    if (link.agenda_item_id && (!item || item.hidden || isPublicInput(item))) return [];
    const dates = item ? [item.meetings?.meeting_date] : [matter?.first_seen, matter?.last_seen];
    return dates.filter((date): date is string => !!date);
  });
}

/**
 * Search real directory pages, not addresses extracted ad hoc from motion or
 * transcript text. A street page can be supported by its lots even when it
 * has no links of its own. A lot cannot borrow another lot's records.
 */
export async function searchProperties(
  query: string, dateFrom: string | null, dateTo: string | null,
): Promise<UnifiedSearchResult[]> {
  const key = addressKey(query);
  if (key.length < 2 || key.length > 100 || !/^[\p{L}\d '’.-]+$/u.test(key)) return [];
  const numbered = /^\d/.test(key);
  const lookup = streetLookup(query);
  const prefix = lookup?.suffix ? key.slice(0, -(lookup.suffix.length + 1)) : key;
  const read = (from: number) => propertyCandidates()
    .ilike("address", (numbered ? "" : "%") + prefix + "%")
    .order("id").range(from, from + 999);

  const rows = [];
  for (;;) {
    const { data, error } = await read(rows.length);
    if (error) {
      console.error("Property search error:", error.message);
      return [];
    }
    rows.push(...data);
    if (data.length < 1000) break;
  }

  const inRange = (date: string) =>
    (!dateFrom || date >= dateFrom) && (!dateTo || date <= dateTo);
  const eligible = rows.filter((row) => {
    if (!row.slug || !row.address) return false;
    const address = addressKey(row.address);
    if (lookup?.suffix) return numbered ? address === key : addressKey(row.street) === key;
    return numbered ? address.startsWith(key) : address.includes(key);
  });
  // Each card only needs the latest visible mention in the selected range.
  const activity = new Map<number, string>();
  const streets = new Map<string, string>();
  for (const row of eligible) {
    const street = addressKey(row.street);
    for (const date of activityDates(row).filter(inRange)) {
      if (date > (activity.get(row.id) ?? "")) activity.set(row.id, date);
      if (date > (streets.get(street) ?? "")) streets.set(street, date);
    }
  }

  const results: UnifiedSearchResult[] = [];
  for (const row of eligible) {
    const isStreet = row.civic_number === "";
    const lastMention = isStreet ? streets.get(addressKey(row.street)) : activity.get(row.id);
    if (!lastMention) continue;
    const exact = addressKey(row.address) === key;
    results.push({
      id: row.id, type: "property", property_slug: row.slug, is_street: isStreet,
      title: row.address, content: "", meeting_id: null,
      meeting_date: lastMention,
      rank_score: exact ? 0.4 : isStreet ? 0.16 : 0.06,
    });
  }
  return results;
}
