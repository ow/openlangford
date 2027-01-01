import type { SupabaseClient } from "@supabase/supabase-js";
import { parseRelatedAddresses } from "../lib/addresses";
import { timelineDecision } from "../lib/timeline-story";
import { isHiddenPropertyStep } from "./property-timeline-edits.server";
import { instruments, motionClaims, tidy } from "./record-decisions.server";

type Lot = { civic_number: string | null; street: string | null; meta?: Record<string, unknown> | null };
type Topic = { id: number; meta?: Record<string, any> | null };
export type StepRow = {
  id: number; matter_id: number; title: string | null; related_address?: unknown;
  motions?: { id: number; text_content: string | null; disposition: string | null; result: string | null; meta?: any }[];
};
type Section = { id: number; agenda_item_id: number; section_title: string | null; section_text: string | null };
export const STEP_FIELDS = "id, matter_id, title, related_address, motions(id, result, disposition, text_content, meta)";
type OtherSite = { address: string; bylaw: string; ref: string; quote: string };

/** A full vote must identify one bylaw. Never follow an incidental parent citation,
 * a different heading or a draft whose adoption is only proposed. */
function decidedBylaw(row: StepRow): string | null {
  const { decisive } = timelineDecision(row.motions);
  if (!decisive || parseRelatedAddresses(row.related_address).length) return null;
  const claims = motionClaims(decisive.text_content, decisive.result, row.title);
  const names = instruments(decisive.text_content);
  const bylaw = names[0];
  return names.length === 1 && bylaw.startsWith("Bylaw ") && instruments(row.title)[0] === bylaw &&
    claims.some(c => c.decided && (c.kind === "adopted" || c.kind === "reading") && c.instruments.includes(bylaw))
    ? bylaw : null;
}

/** A topic can collect years of decisions about many lots. A later amendment
 * affecting just one of them is not another decision about every other lot.
 * Require the complete operative clause between enactment and citation, not
 * a name in a report, a summary, or the absence of a link. Never infer scope
 * from a fragment, a list, a schedule or a range (including shared streets). */
export function otherPropertyProof(property: Lot, row: StepRow, sections: Section[]): OtherSite | null {
  const bylaw = decidedBylaw(row);
  if (!bylaw || !property.civic_number || !property.street) return null;
  const enactments = sections.filter(s => s.agenda_item_id === row.id && /\benacts\b/i.test(s.section_text || ""));
  if (enactments.length !== 1) return null;
  const section = enactments[0];
  const text = tidy(section.section_text);
  if (instruments(section.section_title || text)[0] !== bylaw || instruments(text)[0] !== bylaw) return null;
  const clause = text.match(/\bhereby enacts as follows:\s*1\.\s*(.+?)\s*2\.\s*This Bylaw may be cited\b/i)?.[1];
  if (!clause) return null;
  // Accept a single addition (with optional clause numbering) or a
  // stand-alone site. No wider rule with a reference or an exception.
  const scope = clause.replace(/^[a-z '’.-]+Bylaw No\.? \d+(?:, \d{4})? is amended as follows: (?:a\) )?By adding as Section \d+ \([a-z]+\): (?:[a-z]+\. )?/i, "");
  const site = scope.match(/^(?:all land and improvements|the property|the land),? (?:located |situated )?at ((\d{2,5}) [a-z][a-z'’ -]*? (?:road|rd|street|st|avenue|ave|drive|dr|place|pl|crescent|cres|court|ct|parkway|pkwy|boulevard|blvd|terrace|terr|lane|ln|trail|way|highway|hwy))\.?(?:, owned by [a-z &'’.-]+)?\.?$/i);
  // Identical numbers on different streets could reflect alternate frontages.
  // Ranges, suites, aliases or any uncertainty are never negative evidence.
  if (!site || /\b(?:and|or|except|excluding|including|schedules?)\b/i.test(site[1]) ||
      !/^\d+$/.test(property.civic_number) || Number(site[2]) === Number(property.civic_number)) return null;
  return { address: site[1], bylaw, ref: "section:" + section.id, quote: site[0] };
}

/** The public page, the evidence reader and the fix planner must agree on
 * precisely which steps can be inherited. Explicit links and staff decisions
 * win; an unaddressed follow-on vote stays unless its actual scope is proved. */
export async function scopePropertySteps<T extends StepRow>(
  db: SupabaseClient, property: Lot, topics: Topic[], rows: T[], linked: number[],
) {
  const direct = new Set(linked);
  const visible = rows.filter(r => !isHiddenPropertyStep(property.meta, r.id)
    && !topics.find(t => t.id === r.matter_id)?.meta?.hidden_duplicates?.[String(r.id)]);
  const candidates = visible.filter(row => property.civic_number && !direct.has(row.id) && decidedBylaw(row));
  const elsewhere = new Map<number, OtherSite>();
  let incomplete = false;
  for (let i = 0; i < candidates.length; i += 100) {
    const batch = candidates.slice(i, i + 100);
    try {
      const { data, error } = await db.from("document_sections")
        .select("id, agenda_item_id, section_title, section_text")
        .in("agenda_item_id", batch.map(r => r.id)).ilike("section_text", "%enacts%").limit(1000);
      if (error || !data || data.length === 1000) { incomplete = true; continue; }
      for (const row of batch) {
        const proof = otherPropertyProof(property, row, data);
        if (proof) elsewhere.set(row.id, proof);
      }
    } catch {
      // Keep the unresolved rows visible. Never present a partial lookup as a complete check.
      incomplete = true;
    }
  }
  return { steps: visible.filter(row => !elsewhere.has(row.id)), elsewhere, incomplete };
}
