import { matterContinuation } from "./matter-continuation.server";
import { compareEvents, extractEvents, laterText, reportRecords } from "./matter-outcomes.server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { getAiRequestContext } from "./ai/usage-sink.server";
import { getAiClient } from "./ai/index.server";
import { completeVoteCounts } from "../lib/vote-coverage";
import type { PageFlag } from "../lib/page-review-types";
import type { PageEntry, ReadPage } from "./page-check.server";
import { research } from "./record-research.server";
import { bylawRecords } from "./bylaw-records.server";
import { sourceRecordLines, sourcesFor } from "./sources.server";

/**
 * The page check's second reading: the page's own statements against the records behind them. A topic page's
 * summary, "where it stands" line and visible timeline headlines and descriptions, or a meeting page's item summaries and highlights, go to the
 * review model with each item's motions (text, outcome, complete vote counts), the key facts of its attached
 * reports and its minutes text. One call per page; it answers per statement, and what isn't backed by the records
 * (or contradicts them) becomes an "unsupported" flag that quotes what the record does say.
 */

export type Claim = { id: string; key: string | null; text: string };
/** Records are never cut to fit: a model that sees only part of a report flags true figures as unconfirmed. A page whose
 * records would overflow the review model's context fails openly instead (about 3 million characters, far beyond any
 * real page). */
export const RECORD_LIMIT = 3_000_000;
const KEY_SECTION = /purpose|executive summary|proposal|comment|recommendation|summary|background|discussion|financial/i;

const VerifySchema = z.object({
  verdicts: z.array(z.object({
    id: z.string().describe("The statement's id exactly as given."),
    verdict: z.enum(["supported", "not_in_record", "contradicted", "cannot_check"]),
    source: z.string().nullable().describe("The words in the records that support or contradict it, quoted; null when nothing does."),
    reason: z.string().describe("One plain sentence an editor would understand."),
    fix: z.string().nullable().describe("What should change, as one instruction an editor can approve: e.g. \"Remove this entry from the page\", \"Move this item to the 2022 budget topic\", \"Rewrite the status to say Council rescinded the direction on Nov 4, 2024\", \"Merge with the Shared micromobility parking and licence topic\"." + " Null when supported."),
  })),
});

/** A text's sentences. A sentence ends at ".", "!" or "?" followed by a space and a capital (or the end), never at
 * a decimal point or an abbreviation inside a figure: "$4,408,940.67" split there had read as "67 plus GST". */
export const sentences = (text: string) =>
  text.split(/(?<=[.!?])\s+(?=[A-Z0-9“"‘'(])/).map((s) => s.trim()).filter((s) => s.length > 3);

/** The words that name an item's subject ("REPORTS — Affordable Housing Policy - Staff Report (File …)" → its
 * subject), as a pattern that finds it in minutes or report text whatever the punctuation between words. */
function subjectPattern(title: string): RegExp | null {
  const first = String(title || "").split("\n")[0];
  const subject = (first.includes(" — ") ? first.slice(first.indexOf(" — ") + 3) : first)
    .replace(/^[A-Z][A-Z ,&'/]+\s+[a-z]\)\s+/, "")  // "BYLAWS j) BYLAW NO. 1966 …": the section and its letter
    .replace(/\(File[^)]*\)?/gi, "").replace(/\s+-\s+(Staff Report|Report|Memo|Letter|Presentation)\b.*$/i, "");
  const words = subject.match(/[A-Za-z0-9]+/g) || [];
  if (words.length < 2) return null;
  return new RegExp(words.slice(0, 6).map((w) => w.replace(/[^A-Za-z0-9]/g, "")).join("\\W+"), "i");
}

/** Records for each item, and which items have any. Older imports often left the minutes and reports unattached
 * to their agenda items; for those, the same meeting's unattached text is searched for the item's subject. */
/** Every row of a query, page by page (the API returns at most 1,000 at a time). */
export async function fetchAll<T = any>(build: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: any }>): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build(from, from + 999);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < 1000) return rows;
  }
}

/** A topic's own agenda items. */
export async function topicItemIds(supabase: SupabaseClient, matterId: number): Promise<number[]> {
  const rows = await fetchAll<{ id: number }>((from, to) =>
    supabase.from("agenda_items").select("id").eq("matter_id", matterId).order("id").range(from, to));
  return rows.map((r) => r.id);
}

/** Records for each item, and which items have any. Older imports often left the minutes and reports unattached
 * to their agenda items: for every item without a motion of its own (even one with its staff report attached), the
 * same meeting's unattached text is searched for the item's subject, since the minutes are where the decision is.
 * Nothing is cut: motions, report text and minutes go in whole. (2026-11-06: item 973 had its staff report attached
 * but no motion, so the minutes saying "That Council approve Council Policy POL-0155-ADMIN … CARRIED" never reached
 * the fix agent, which wrote that the record doesn't say what Council decided.) */
export async function itemRecords(supabase: SupabaseClient, itemIds: number[]): Promise<{ text: string; covered: Set<number>; descriptions: Map<number, string> }> {
  const covered = new Set<number>();
  if (!itemIds.length) return { text: "", covered, descriptions: new Map() };
  const chunks = Array.from({ length: Math.ceil(itemIds.length / 200) }, (_, i) => itemIds.slice(i * 200, i * 200 + 200));
  const each = async <T,>(build: (ids: number[], from: number, to: number) => PromiseLike<{ data: T[] | null; error: any }>) =>
    (await Promise.all(chunks.map((ids) => fetchAll<T>((from, to) => build(ids, from, to))))).flat();
  const [items, motions, docs, sections] = await Promise.all([
    each<any>((ids, from, to) => supabase.from("agenda_items").select("id, meeting_id, title, plain_english_summary, meetings(meeting_date, title)").in("id", ids).order("id").range(from, to)),
    each<any>((ids, from, to) => supabase.from("motions").select("id, agenda_item_id, text_content, result, disposition, mover, seconder, meta, votes(person_id, vote)").in("agenda_item_id", ids).order("id").range(from, to)),
    each<any>((ids, from, to) => supabase.from("extracted_documents").select("agenda_item_id, title, key_facts").in("agenda_item_id", ids).order("id").range(from, to)),
    each<any>((ids, from, to) => supabase.from("document_sections").select("id, agenda_item_id, section_title, section_text, section_order").in("agenda_item_id", ids)
      .order("section_order").order("id").range(from, to)),
  ]);
  const hasMotion = (id: number) => motions.some((r) => r.agenda_item_id === id);
  const bare = items.filter((i) => !hasMotion(i.id) && i.meeting_id);
  const loose = new Map<number, string[]>();  // meeting → its unattached minutes/report text
  if (bare.length) {
    const meetingDocs = await fetchAll<any>((from, to) => supabase.from("documents").select("id, meeting_id")
      .in("meeting_id", [...new Set(bare.map((i) => i.meeting_id))]).order("id").range(from, to));
    const docMeeting = new Map(meetingDocs.map((d) => [d.id, d.meeting_id]));
    if (docMeeting.size) {
      const free = await fetchAll<any>((from, to) => supabase.from("document_sections").select("document_id, section_text")
        .in("document_id", [...docMeeting.keys()]).is("agenda_item_id", null).order("section_order").order("id").range(from, to));
      for (const s of free) {
        const mid = docMeeting.get(s.document_id);
        if (mid && s.section_text) loose.set(mid, [...(loose.get(mid) || []), s.section_text]);
      }
    }
  }
  const out: string[] = [];
  const shown = new Map<string, number>();  // an unattached section already given in full -> the item it was given under
  for (const item of items) {
    const meeting = Array.isArray(item.meetings) ? item.meetings[0] : item.meetings;
    // Council minutes often file a decision under the name of the referring committee.
    // Supply the body that actually met, independently of the heading.
    const title = String(item.title || "").split("\n")[0];
    const authority = meeting?.title && /committee/i.test(title)
      ? `[Meeting: ${meeting.title}; the agenda heading below is not the voting body] ` : "";
    const lines = [`ITEM ${item.id} (${meeting?.meeting_date ?? "date unknown"}): ${authority}${title}`];
    for (const m of motions.filter((m) => m.agenda_item_id === item.id)) {
      const counts = completeVoteCounts(m);
      const opposed = (m.votes || []).filter((v: any) => v.vote === "No").length;
      lines.push(`  MOTION: ${String(m.text_content || "")} | RESULT: ${m.result || "not recorded"}` +
        `${counts ? ` | VOTE ${counts.yes}–${counts.no}` : opposed ? ` | ${opposed} named as opposed (full vote not recorded)` : ""}` +
        `${m.mover ? ` | moved by ${m.mover}` : ""}${m.seconder ? `, seconded by ${m.seconder}` : ""} | MOTION ID: ${m.id}${m.disposition ? ` | DISPOSITION: ${m.disposition}` : ""}`);
    }
    for (const d of docs.filter((d) => d.agenda_item_id === item.id)) {
      const facts = Array.isArray(d.key_facts) ? d.key_facts.join("; ") : "";
      // Extracted by a model from the report: a pointer to what the report covers, not the report's words.
      if (facts) lines.push(`  NOTES (model-extracted from report "${d.title}"): ${facts}`);
    }
    const text = sections.filter((s) => s.agenda_item_id === item.id)
      .map((s) => `${s.section_title ? `${s.section_title}: ` : ""}${s.section_text || ""}`).join(" ").replace(/\s+/g, " ");
    if (text) lines.push(`  DOCUMENT TEXT: ${text}`);
    const pattern = !hasMotion(item.id) ? subjectPattern(item.title) : null;
    if (pattern) {
      // Each unattached minutes or report section of the same meeting that names the item's subject, whole (once: a
      // second item at the same meeting points back to it).
      for (const t of (loose.get(item.meeting_id) || []).filter((t) => pattern.test(t))) {
        const flat = t.replace(/\s+/g, " ");
        const before = shown.get(flat);
        if (before !== undefined) lines.push(`  MINUTES OR REPORT TEXT FROM THIS MEETING: the same text as given under ITEM ${before}.`);
        else { shown.set(flat, item.id); lines.push(`  MINUTES OR REPORT TEXT FROM THIS MEETING: ${flat}`); }
      }
    }
    if (lines.length > 1) covered.add(item.id);
    else lines.push("  (no minutes, motions or reports found for this item)");
    out.push(lines.join("\n"));
  }
  const text = out.join("\n\n");
  if (text.length > RECORD_LIMIT) throw new Error(`The records behind this page are ${text.length.toLocaleString()} characters, more than the review model can read at once.`);
  return { text, covered, descriptions: new Map(items.filter(i => i.plain_english_summary).map(i => [i.id, i.plain_english_summary])) };
}

type LegacyAgendaText = { headlines?: Record<string, string>; descriptions?: Map<number, string> };

/** The actual agenda text a resident sees. Keep the headline and body separate: a true headline
 * ("Staff report on …") can sit above a false description ("no decision recorded"). The same helper
 * is used for fix re-checks, so rewriting the headline alone cannot clear a wrong body. */
export function visibleAgendaClaims(entries: PageEntry[], covered: Set<number>, keys?: Set<string>, legacy?: LegacyAgendaText): Claim[] {
  const normalize = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ").replace(/[.!?]$/, "");
  return entries.flatMap((entry) => {
    const id = entry.key.match(/^agenda-(\d+)$/)?.[1];
    if (!id || !covered.has(Number(id)) || (keys && !keys.has(entry.key))) return [];
    // Older rendered snapshots don't have the markers. Only use their stored text when the actual
    // entry contains it; never send a hidden/folded item's headline or a replaced description.
    const shown = (text?: string) => {
      const tidy = (s: string) => s.replace(/\s+([.,;:!?])/g, "$1").replace(/\s+/g, " ").trim();
      return text && tidy(entry.text).includes(tidy(text)) ? text : undefined;
    };
    const headline = (entry.agendaHeadline ?? shown(legacy?.headlines?.[id]))?.trim();
    const body = (entry.agendaDescription ?? shown(legacy?.descriptions?.get(Number(id))))?.trim();
    return [
      ...(headline ? [{ id: `line-${id}`, key: entry.key, text: `Timeline line for item ${id}: ${headline}` }] : []),
      ...(body && (!headline || normalize(body) !== normalize(headline)) ?
        [{ id: `body-${id}`, key: entry.key, text: `Timeline description for item ${id}: ${body}` }] : []),
      ...(entry.agendaDecisions || []).flatMap((decision) => [
        ...(decision.text ? [{ id: `decision-${decision.id}`, key: entry.key,
          text: `Decision for item ${id}, motion ${decision.id}: ${decision.text}` }] : []),
        ...(decision.outcome ? [{ id: `outcome-${decision.id}`, key: entry.key,
          text: `Outcome badge for item ${id}, motion ${decision.id}: ${decision.outcome}` }] : []),
      ]),
    ];
  });
}

export function visibleBadgeClaim(page: ReadPage): Claim[] {
  // Older snapshots don't have a badge marker. Their badge, if present, is the first text before
  // the report/follow controls. Never treat an absent Active badge as a claim.
  const badge = page.matterBadge ?? page.body.match(/^([^·]+) · Report Follow(?: ·|$)/)?.[1]?.trim();
  return badge ? [{ id: "badge", key: null, text: `Status badge: ${badge}` }] : [];
}

/** The statements a page makes and the records behind them, for a topic or a meeting page; null for others. */
export async function claimsAndRecords(supabase: SupabaseClient, path: string, page?: ReadPage | PageEntry[]): Promise<{ claims: Claim[]; records: string; uncovered?: number; chronology?: string } | null> {
  const topic = path.match(/^\/matters\/([^/]+)$/)?.[1];
  const meeting = path.match(/^\/meetings\/([^/]+)$/)?.[1];
  if (topic) {
    const { data: m, error: readError } = await supabase.from("matters").select("id, plain_english_summary, meta").eq("slug", topic).maybeSingle();
    if (readError) throw new Error("Could not load the topic");
    if (!m) return null;
    const meta = (m.meta || {}) as Record<string, any>;
    const ids = await topicItemIds(supabase, m.id);
    const claims: Claim[] = [
      ...sentences(m.plain_english_summary || "").map((t, i) => ({ id: `summary-${i}`, key: null, text: `Summary: ${t}` })),
      ...(meta.status_line ? [{ id: "status", key: null, text: `Where it stands: ${meta.status_line}` }] : []),
    ];
    const [records, bylaws, sources] = await Promise.all([itemRecords(supabase, ids), bylawRecords(supabase, m.id), sourcesFor(supabase, { matterId: m.id })]);
    // Only statements there's something to check against: a line about an item with no records is left alone,
    // and the summary and status only when at least one item has records.
    const checkable = records.covered.size > 0 ? claims : [];
    if (page) {
      checkable.push(...visibleAgendaClaims(Array.isArray(page) ? page : page.entries, records.covered, undefined,
        { headlines: meta.timeline_headlines, descriptions: records.descriptions }));
      if (!Array.isArray(page) && records.covered.size > 0) checkable.push(...visibleBadgeClaim(page));
    }
    else {
      // Records-only callers don't render the page (e.g. an assessment of a reader report).
      checkable.push(...Object.entries((meta.timeline_headlines || {}) as Record<string, string>)
        .filter(([id]) => records.covered.has(Number(id)))
        .map(([id, t]) => ({ id: `line-${id}`, key: `agenda-${id}`, text: `Timeline line for item ${id}: ${t}` })));
    }
    // The independent chronology gets raw records only, never the topic's draft text.
    const story = page && !Array.isArray(page) && getAiRequestContext()?.staffStudio;
    const [reports, later] = story ? await Promise.all([
      reportRecords(supabase, m.id, page as ReadPage), matterContinuation(supabase, m.id),
    ]) : ["", ""];
    const chronology = [records.text, reports, laterText(later)].filter(Boolean).join("\n\n");
    const uncovered = page && !Array.isArray(page) ? page.entries.filter(e =>
      /^agenda-\d+$/.test(e.key) && !records.covered.has(Number(e.key.slice(7)))).length : 0;
    return { claims: checkable, uncovered, chronology: story ? chronology : undefined,
      records: [chronology, bylaws, sourceRecordLines(sources)].filter(Boolean).join("\n\n") };
  }
  if (meeting) {
    const { data: mt } = await supabase.from("meetings").select("id, meta").eq("slug", meeting).maybeSingle();
    if (!mt) return null;
    const list = await fetchAll<any>((from, to) => supabase.from("agenda_items").select("id, plain_english_summary").eq("meeting_id", mt.id).order("id").range(from, to));
    const bullets = ((mt.meta as any)?.highlights?.bullets || []) as string[];
    const claims: Claim[] = [
      ...bullets.map((t, i) => ({ id: `highlight-${i}`, key: null, text: `Meeting highlight: ${t}` })),
      ...list.filter((i) => i.plain_english_summary).map((i) => ({ id: `item-${i.id}`, key: `item-${i.id}`, text: `Summary of item ${i.id}: ${i.plain_english_summary}` })),
    ];
    const records = await itemRecords(supabase, list.map((i) => i.id));
    const checkable = claims.filter((c) => c.id.startsWith("item-") ? records.covered.has(Number(c.id.slice(5))) : records.covered.size > 0);
    return { claims: checkable, records: records.text };
  }
  return null;
}

/** The prompt that compares a page's statements with the records behind them. */
export function verifyPrompt(claims: Claim[], records: string) {
  return `You check a page of Open Langford (a site that follows Langford City council) against the council's own
records. For each numbered statement the page makes, say whether the records support it:
Lines marked NOTES were written by a model from a report and may be wrong: they can tell you what a report covers, but
a statement only a NOTES line backs is not_in_record ("only in a model-written summary of the report").
- supported: the records say this (paraphrase is fine; a reasonable plain-language summary of a motion is supported).
- not_in_record: nothing in the records says it (an invented detail, a number or outcome the records don't give).
- contradicted: the records say something different (a different address, count, outcome, date or step).
- cannot_check: the records given are too thin to judge it (only a title, or text that doesn't cover this
  part of the item). Missing records are not a problem with the page: use this, never not_in_record, when the
  records simply don't reach that far.
An outcome badge beside a motion refers to that particular motion, not the overall approval or completion of the project.
The topic's status badge does refer to the topic as a whole. "No activity since" refers to the last recorded activity,
not whether a project has been built or abandoned. The report and bylaw parts of the same step may be folded together. Consider all motions for the same bylaw at the same meeting. Do not confuse a separate hearing with a vote. Judge facts, not style. What follows from what something is, or from how a city council works, needs no record
(development cost charges pay for growth's roads and parks; a public hearing is where residents speak; a bylaw
adopted is in force): call it supported. Check what is specific to this item: its numbers, dates, places, steps,
purpose and outcome. Quote the record's words in "source" whenever you can.
A SIGNED BYLAW line is the certified bylaw's own record of its readings and adoption: it outranks a motion's wording
in the minutes (a "first reading" motion on the day the signed bylaw says it was adopted means it was adopted), so a
statement that the bylaw was adopted on that date is supported, and one that it only got a first reading is
contradicted.
A SOURCE line is from outside Council's record: the City's own publication, or someone else's report (it says who).
It supports only a statement that carries that attribution ("Victoria News reported the City paid about $2.2M";
"the City said in a news release…"): the same fact stated as Council's own doing, with no attribution, is
not_in_record. A City publication is the City speaking and may be relied on as its own words.

STATEMENTS
${claims.map((c) => `[${c.id}] ${c.text}`).join("\n")}

RECORDS
${records}`;
}

/** Flags for the page's statements that its records don't back. Empty when the page has no checkable statements. */
export async function verifyAgainstRecords(supabase: SupabaseClient, path: string, page?: ReadPage | PageEntry[], coverage?: { warning: string | null }): Promise<PageFlag[]> {
  const input = await claimsAndRecords(supabase, path, page);
  const matter = path.startsWith("/matters/") && page && !Array.isArray(page) ? page : null;
  const warn = (why: string) => { if (coverage && matter) coverage.warning = "Couldn’t verify " + why; };
  if (!input || !input.claims.length || !input.records) {
    warn("this topic: no supporting records were found for its statements.");
    return [];
  }
  const events = input.chronology ? await extractEvents(input.chronology, () => warn("every outcome against a source passage.")) : [];
  if (input.uncovered || (input.chronology && !events.length)) {
    warn("every outcome from the available records.");
  }
  const gaps = matter && events.length ? await compareEvents(events, matter) : [];
  const prompt = verifyPrompt(input.claims, input.records);
  const result = await getAiClient().json({ stage: "verify", prompt, schema: VerifySchema, schemaName: "page_verify" });
  if (getAiRequestContext()?.staffStudio) {
    const checked = new Set(result.data.verdicts.map(v => v.id));
    if (checked.size !== result.data.verdicts.length || checked.size !== input.claims.length ||
        input.claims.some(c => !checked.has(c.id))) throw new Error("Studio did not verify every statement");
  }
  const unknown = result.data.verdicts.filter(v => v.verdict === "cannot_check");
  if (unknown.length) warn("all statements. " + unknown[0].reason);
  const byId = new Map(input.claims.map((c) => [c.id, c]));
  const doubted = result.data.verdicts.filter((v) => (v.verdict === "not_in_record" || v.verdict === "contradicted") && byId.has(v.id));
  // Before anything is flagged, the reviewer researches it in all of the City's records: a figure missing from the
  // records filed on this page is often in a report filed under another meeting, or said on video.
  const findings = await mapLimit(doubted, 4, (v) => research(supabase,
    `Does the City's record support this statement on ${path}: "${byId.get(v.id)!.text}"?`,
    `The records filed on this page ${v.verdict === "contradicted" ? "seem to contradict it" : "don't contain it"}: ${v.reason}` +
      `${v.source ? ` They say: "${v.source}"` : ""}`).catch(() => null));
  const flags: PageFlag[] = doubted.flatMap((v, i) => {
    const claim = byId.get(v.id)!;
    const found = findings[i];
    if (found?.verdict === "supported") return [];
    const contradicted = found?.verdict === "contradicted" || (!found && v.verdict === "contradicted");
    const said = found?.quote ? `${found.quote}${found.ref ? ` (${found.ref})` : ""}` : v.source;
    return [{
      key: claim.key, problem: "unsupported" as const, verdict: null, fix: v.fix,
      reason: `${contradicted ? "Contradicted by the record" : "Not in the record"}: ${found ? found.explanation : v.reason}` +
        `${said ? ` The record says: “${said}”` : ""}${found ? " (searched all of the City's records)" : ""}`,
      excerpt: claim.text,
      ...(found ? { research: { verdict: found.verdict, explanation: found.explanation, quote: found.quote, ref: found.ref } } : {}),
    }];
  });
  // The same entry can also have an unrelated reader flag. Never let that hide a record discrepancy.
  return [...flags, ...gaps.filter(g => !flags.some(f => f.key === g.key && f.key !== null && f.research?.verdict === "contradicted"))];
}

/** Run `fn` over `items` with at most `limit` running at once, results in order. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]); }
  }));
  return out;
}

/**
 * The fix agent's re-check: whether these statements (the ones a fix just wrote) hold against the records, in one call on
 * the review stage and without the research loop. Returns the verdict and a plain reason per statement id.
 */
export async function recheckClaims(claims: Claim[], records: string, signal?: AbortSignal): Promise<Map<string, { verdict: string; reason: string }>> {
  if (!claims.length || !records) return new Map();
  const { data } = await getAiClient().json({ stage: "review", prompt: verifyPrompt(claims, records), schema: VerifySchema, schemaName: "page_recheck", signal });
  return new Map(data.verdicts.map((v) => [v.id, { verdict: v.verdict, reason: v.reason }]));
}
