import type { SupabaseClient } from "@supabase/supabase-js";
import type { PageFlag } from "../lib/page-review-types";
import { quoteInRecords, squash } from "./fix-ops.server";

const KEY = "staff_hidden_timeline_steps";
type PropertyMeta = Record<string, unknown>;

/** This hiding applies at one address, not on the linked topic or at any other address. */
export function isHiddenPropertyStep(meta: PropertyMeta | null | undefined, id: number): boolean {
  const hidden = meta?.[KEY];
  return Array.isArray(hidden) && hidden.includes(id);
}

/** Only a staff-approved, exact row on this property can be hidden, and only with record evidence. */
export function stepHideProblem(
  key: string | null, flags: PageFlag[], stepIds: number[], directlyLinkedIds: number[], quote: string | null, records: string,
): string | null {
  const match = key?.match(/^step-([1-9]\d*)$/);
  if (!match || !stepIds.includes(Number(match[1]))) return "that step is not on this timeline";
  if (!flags.some((f) => f.key === key && f.verdict === "agree" && !f.fixed && (f.problem === "different_story" || f.problem === "duplicate"))) {
    return "staff did not approve removing that exact step";
  }
  // A direct property record may be relevant even where its topic title is another address.
  if (directlyLinkedIds.includes(Number(match[1]))) return "the official item is directly linked to this property";
  if (squash(quote || "").length < 12 || !quoteInRecords(quote, records)) return "there is no exact supporting record excerpt";
  return null;
}

export async function hidePropertySteps(supabase: SupabaseClient, propertyId: number, ids: number[]): Promise<string | null> {
  if (!ids.length) return null;
  // Preserve the property lead and concurrent staff edits. Retry a lost compare-and-set,
  // rather than replacing someone else's changes to the same row.
  for (let attempt = 0; attempt < 3; attempt++) {
    const { data, error } = await supabase.from("properties").select("meta").eq("id", propertyId).single();
    if (error || !data) return "the address could not be read";
    const existing = data.meta as PropertyMeta | null;
    const prior = existing?.[KEY];
    const hidden = Array.isArray(prior) ? prior.filter((id): id is number => typeof id === "number" && Number.isSafeInteger(id) && id > 0) : [];
    const next = [...new Set([...hidden, ...ids])].sort((a, b) => a - b);
    if (next.length === hidden.length) return null;
    const update = supabase.from("properties").update({ meta: { ...(existing ?? {}), [KEY]: next } }).eq("id", propertyId);
    const written = await (existing === null ? update.is("meta", null) : update.eq("meta", JSON.stringify(existing))).select("id").maybeSingle();
    if (written.error) return "the address timeline could not be saved";
    if (written.data) return null;
  }
  return "the address was changed at the same time; retry Fix";
}
