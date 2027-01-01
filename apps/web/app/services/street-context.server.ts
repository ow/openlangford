import { isPublicInput } from "../lib/public-input";
import { displayTitle } from "../lib/display-text";
import { meetingPath } from "../lib/paths";
import { mentionedStreet, type StreetLookup } from "../lib/street-lookup";
import { getSupabasePublicClient } from "../lib/supabase.server";
import type { QuickMatch } from "./quick-search.server";

/** Related records only. Don't manufacture a property or index the names
 * and addresses of speakers in submissions, minutes or public input. */
export async function streetContext(lookup: StreetLookup): Promise<QuickMatch[]> {
  const db = getSupabasePublicClient();
  const { tokens, suffix } = lookup;
  // The tokens are validated letters, not user-supplied tsquery syntax.
  const phrase = tokens.join(" <-> ") + (suffix ? "" : ":*");
  const [pages, records] = await Promise.all([
    db.from("properties").select("id, slug, address, civic_number")
      .eq("hidden", false).is("meta->>merged_into", null).eq("civic_number", "").ilike("address", tokens.join(" ") + "%").limit(5),
    db.from("motions").select("agenda_item_id, text_content, agenda_items!inner(title, category), meetings!inner(slug, meeting_date)")
      .textSearch("text_search", phrase, { config: "english" })
      .is("agenda_items.meta->>hidden", null)
      .order("meetings(meeting_date)", { ascending: false })
      .limit(24),
  ]);
  const matches: QuickMatch[] = [];
  for (const p of pages.data ?? []) {
    if (p.civic_number !== "" || !mentionedStreet(p.address, lookup)) continue;
    matches.push({
      type: "street", id: p.id, title: p.address, href: "/properties/" + p.slug,
      subtitle: "Street overview", exact: false, score: 80,
    });
  }
  const seen = new Set<number>();
  for (const row of records.data ?? []) {
    if (!row.agenda_item_id || !row.meetings.slug || seen.has(row.agenda_item_id)) continue;
    if (isPublicInput(row.agenda_items)) continue;
    const label = mentionedStreet(row.text_content ?? "", lookup);
    if (!label || !row.agenda_items.title) continue;
    seen.add(row.agenda_item_id);
    const date = new Date(row.meetings.meeting_date + "T12:00:00").toLocaleDateString("en-CA", {
      day: "numeric", month: "short", year: "numeric",
    });
    matches.push({
      type: "street", id: row.agenda_item_id, title: displayTitle(row.agenda_items.title),
      subtitle: label + " · " + date, href: meetingPath(row.meetings, "#item-" + row.agenda_item_id),
      exact: false, score: 75,
    });
  }
  return matches.slice(0, 4);
}
