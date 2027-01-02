import { citedPassages, markPassages, PropertyCitations, researchSelectors, withoutPassageLabels, type Passage, type PropertyPassages, type SelectionIssue, type PropertyScope, sectionReader,siteIdentityFor } from "./property-passages.server";
import { createMatterTools } from "./matter-tools.server";
import { matterContinuation } from "./matter-continuation.server";
import { compareEvents, crossFiledEvidence, extractEvents, laterText, legislativeIdentifiers, reportRecords,
  type CandidateRecord } from "./matter-outcomes.server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { getAiRequestContext } from "./ai/usage-sink.server";
import { getAiClient } from "./ai/index.server";
import { completeVoteCounts } from "../lib/vote-coverage";
import type { PageFlag } from "../lib/page-review-types";
import type { PageEntry, ReadPage } from "./page-check.server";
import { research, readRecord, CHECK_STATEMENT } from "./record-research.server";
import { carriedDecision, checkCitations, differentFile, citationRef, contestedStep, otherBylawHeading, quoteBacked, linkedLooseItemRecords, type CitationQuestion, type CitationSession } from "./citation-gate.server";
import { reviewTrace } from "./review-trace.server";
import { bylawRecords } from "./bylaw-records.server";
import { sourceRecordLines, sourcesFor } from "./sources.server";
import { PROPERTY_VERIFY_GUIDANCE, propertyEvidence, refInContext } from "./property-evidence.server";
import { namesProperty } from "./property-search.server";
import { instruments } from "./record-decisions.server";

/**
 * The page check's second reading: the page's own statements against the records behind them. A topic page's
 * summary, "where it stands" line and visible timeline headlines and descriptions, or a meeting page's item summaries and highlights, go to the
 * review model with each item's motions (text, outcome, complete vote counts), the key facts of its attached
 * reports and its minutes text. One call per page; it answers per statement, and what isn't backed by the records
 * (or contradicts them) becomes an "unsupported" flag that quotes what the record does say.
 */

/** `context` names the one block of records a statement may be proved from (an address page keeps its proposals
 * apart: property-evidence.server.ts). Without it, the page's records as a whole back the statement.
 * `subject` is the statement's own words without the topic title that frames it: the permit and bylaw numbers in it
 * say which application it is about, and a record about another one is never its proof (citation-gate.server.ts). */
export type Claim = { id: string; key: string | null; text: string; context?: string; subject?: string;
  decision?: CitationQuestion["decision"];
  timeline?: CitationQuestion["timeline"];
  omnibus?: CitationQuestion["omnibus"];
  /** The bylaws and files of the topic or meeting item the statement belongs to ("Bylaw 1891"). They say what a
   * statement is about when its own words name none ("One step from final approval."). */
  about?: string[];
  /** The topic a statement about the topic as a whole stands for (its summary, status line and status badge), by the
   * topic's title and identifier. "No activity since 2016" names no subject: without this, neither the follow-up
   * search nor the blind judge can tell this topic's own record from one where its address only comes up. */
  topic?: string };
/** The words that say which bylaw or file a statement is about. An address page's statement carries them, because
 * its text is framed by a topic's title. A topic or meeting statement is its text without the label in front ("Timeline
 * line for item 7000: ", "Summary of item 3236: "), which names no bylaw or file. With them, a passage about another
 * bylaw or file is never the statement's proof on any page: two motions filed under one item do not prove each other. */
/** What the follow-up search is told about a statement on the topic as a whole. A search that roams the City's
 * records finds the topic's address and people in other matters' records too; which of those is the topic's own is a
 * question of what the record is about, so it is put to the model with the topic named, not matched on words. */
const topicScope = (topic?: string) => topic ? `
This statement is on the page of the topic "${topic}" and is about that topic as a whole. Only a record of that
topic's own request, application or decision bears on it. Before you cite a record, settle whose request or
application it records and what part this topic's address and people play in it. Someone who gives the topic's address
while speaking on another application, a neighbouring property's file, or a record that names the address in passing
is the other matter's record: it neither supports nor contradicts a statement about this topic's own activity.` : "";
const subjectOf = (claim: Claim) => claim.subject ?? claim.text.slice(claim.text.indexOf(": ") + 2);
export type VerifyCoverage = {
  warning: string | null;
  state?: VerifyState;
  /** Only set after completing every comparison and follow-up for an address. */
  propertyFinding?: { kind: "notes"; count: number } | { kind: "conflict" };
};
/** Why a page's statements were or weren't compared with the records. Only "compared" and "incomplete" reach the model. */
export type VerifyState = "unsupported_type" | "not_found" | "no_claims" | "no_records" | "incomplete" | "compared";
const VERIFIED_KINDS: Record<string, string> = { matters: "topic", meetings: "meeting", properties: "address" };
const verifiedNoun = (path: string): string | undefined => VERIFIED_KINDS[path.match(/^\/([a-z]+)\/[^/]+$/)?.[1] ?? ""];
type VerifyInput = NonNullable<Awaited<ReturnType<typeof claimsAndRecords>>>;

/** Which of the six a page's input is. Four are different reasons nothing is compared, and each is named, so "no
 * records" is never a stand-in for "not built", "not found" or "nothing to test". */
export function verifyInputState(path: string, input: VerifyInput | null): VerifyState {
  if (!verifiedNoun(path)) return "unsupported_type";
  if (!input) return "not_found";
  if (!input.records) return "no_records";
  if (!input.claims.length) return "no_claims";
  return input.incomplete?.length || input.uncovered ? "incomplete" : "compared";
}
/** What the editor is told when nothing was compared. */
export function notComparedReason(path: string, state: VerifyState): string | null {
  const noun = verifiedNoun(path);
  return state === "unsupported_type" ? "Couldn’t verify this page: the record check doesn’t cover this kind of page, so none of its statements were compared with the records."
    : state === "not_found" ? `Couldn’t verify this ${noun}: it wasn’t found in the database, so there was nothing to compare.`
    : state === "no_records" ? `Couldn’t verify this ${noun}: no supporting records were found for its statements.`
    : state === "no_claims" ? `Couldn’t verify this ${noun}: its records were found, but the page makes no statements they can be compared with.`
    : null;
}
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

const AddressSchema = z.object({
  verdicts: z.array(VerifySchema.shape.verdicts.element.extend({
    citations: PropertyCitations,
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
export async function itemRecords(supabase: SupabaseClient, itemIds: number[], index?: Map<string, Passage>, scope?: PropertyScope): Promise<{ text: string; covered: Set<number>; descriptions: Map<number, string>; meetingIds: number[] }> {
  const covered = new Set<number>();
  if (!itemIds.length) return { text: "", covered, descriptions: new Map(), meetingIds: [] };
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
  const bare = items.filter((i) => i.meeting_id);
  const meetingIds = [...new Set<number>(bare.map(i => i.meeting_id))];
  const loose = new Map<number, {id:number;text:string;minutes:boolean}[]>();  // meeting → its unattached minutes/report text
  if (bare.length) {
    const meetingDocs = await fetchAll<any>((from, to) => supabase.from("documents").select("id, meeting_id, category")
      .in("meeting_id", meetingIds).order("id").range(from, to));
    const docMeeting = new Map(meetingDocs.map((d) => [d.id, d.meeting_id]));
    if (docMeeting.size) {
      const free = await fetchAll<any>((from, to) => supabase.from("document_sections").select("id, document_id, section_text")
        .in("document_id", [...docMeeting.keys()]).is("agenda_item_id", null).order("section_order").order("id").range(from, to));
      for (const s of free) {
        const mid = docMeeting.get(s.document_id);
        if (mid && s.section_text) loose.set(mid, [...(loose.get(mid) || []), {id:s.id,text:s.section_text,minutes:/minut/i.test(meetingDocs.find(d=>d.id===s.document_id)?.category??"")}]);
      }
    }
  }
  const out: string[] = [];
  const shown = new Map<number, number>();  // an unattached section already given in full -> the item it was given under
  // The address verifier calls this once per proposal. Use real application
  // numbers across its items for recall, never another proposal's files.
  const files = new Set(scope ? [...scope.files, ...items.flatMap(i=>instruments(i.title)),
    ...motions.flatMap(m=>instruments(m.text_content))] : []);
  for (const item of items) {
    const meeting = Array.isArray(item.meetings) ? item.meetings[0] : item.meetings;
    // Council minutes often file a decision under the name of the referring committee.
    // Supply the body that actually met, independently of the heading.
    const title = index ? String(item.title || "").replace(/\s+/g, " ").trim() : String(item.title || "").split("\n")[0];
    const authority = meeting?.title && /committee/i.test(title)
      ? `[Meeting: ${meeting.title}; the agenda heading below is not the voting body] ` : "";
    const lines = [`ITEM ${item.id} (${meeting?.meeting_date ?? "date unknown"}): ${authority}${title}`];
    for (const m of motions.filter((m) => m.agenda_item_id === item.id)) {
      const counts = completeVoteCounts(m);
      const opposed = (m.votes || []).filter((v: any) => v.vote === "No").length;
      const motion = `${String(m.text_content || "")} | RESULT: ${m.result || "not recorded"}` +
        `${counts ? ` | VOTE ${counts.yes}–${counts.no}` : opposed ? ` | ${opposed} named as opposed (full vote not recorded)` : ""}` +
        `${m.mover ? ` | moved by ${m.mover}` : ""}${m.seconder ? `, seconded by ${m.seconder}` : ""} | MOTION ID: ${m.id}${m.disposition ? ` | DISPOSITION: ${m.disposition}` : ""}`;
      lines.push(index ? "  " + markPassages(index, "motion:" + m.id, lines[0], motion, [], item.meeting_id) : "  MOTION: " + motion);
    }
    // Negative provenance only: a bare unattached copy of a motion must
    // not erase a real conflict between the linked item title and its vote.
    const conflictRecords = lines.length > 1 ? [withoutPassageLabels(lines.join("\n"))] : [];
    for (const d of docs.filter((d) => d.agenda_item_id === item.id)) {
      const facts = Array.isArray(d.key_facts) ? d.key_facts.join("; ") : "";
      // Extracted by a model from the report: a pointer to what the report covers, not the report's words.
      if (facts) lines.push(`  NOTES (model-extracted from report "${d.title}"): ${facts}`);
    }
    const text = sections.filter((s) => s.agenda_item_id === item.id)
      .map((s) => (s.section_title ? s.section_title + ": " : "") + markPassages(index, "section:" + s.id, lines[0], String(s.section_text || "").replace(/\s+/g, " "), conflictRecords, item.meeting_id, String(s.section_text || ""))).join(" ").replace(/\s+/g, " ");
    if (text) lines.push(`  DOCUMENT TEXT: ${text}\n  SECTION REFS: ${sections.filter(s=>s.agenda_item_id===item.id).map(s=>"section:"+s.id).join(", ")}`);
    const pattern = subjectPattern(item.title);
    const identifiers = legislativeIdentifiers(item.title ?? "");
    // Each loose section needs an independent subject match. A carried motion
    // elsewhere in the same minutes is not a decision on this item. Exact
    // legislative identifiers still catch shortened, un-ingested bylaw headings
    // such as the Strandlund adoption under 12.14, distinct from item 9.5.
    let matched = false;
    const namesLot = scope && namesProperty(title,scope);
    {
      for (const t of loose.get(item.meeting_id) || []) {
        const flat = t.text.replace(/\s+/g, " ");
        const before = shown.get(t.id);
        const heading = `SECTION ${t.id} (${meeting?.meeting_date ?? "date unknown"}): Unattached ${t.minutes ? "minutes" : "report text"} of ${meeting?.title ?? "this meeting"} (may concern other items)`;
        const namesSubject = pattern?.test(flat) || legislativeIdentifiers(flat).some(id => identifiers.includes(id));
        if (!namesSubject) {
          if (!scope) continue;
          const named = instruments(flat);
          const sameFile = named.some(name=>files.has(name));
          const sameLot = namesLot && namesProperty(flat,scope);
          // A real same-file report may cite parent zoning bylaws or
          // neighboring entries in the same packet. Those mentions do not
          // disqualify its primary excerpts. Conversely a different file
          // with an incidental reference to our address is not enough.
          const foreignFile = named.some(name=>!files.has(name) &&
            [...files].some(own=>own.split(" ")[0]===name.split(" ")[0]));
          if (foreignFile && !sameFile) continue;
          // A same-meeting passage can recover a motionless agenda row
          // from its exact file even when it omits the civic address.
          // A staff report can identify the proposed site without a file
          // number as well. These are *candidates*, not proof of a vote.
          const missingPrimary = !motions.some(m=>m.agenda_item_id===item.id) &&
            !sections.some(s=>s.agenda_item_id===item.id);
          if (!sameLot && !(sameFile && t.minutes && missingPrimary)) {
            if (sameFile) {
              const ref = "section:" + t.id;
              const previous = scope.deferred.get(ref);
              scope.deferred.set(ref,{ ref, heading, text:t.text, meetingId:item.meeting_id,
                conflicts:[...new Set([...(previous?.conflicts ?? []), ...conflictRecords])] });
            }
            continue;
          }
        }
        matched = true;
        const labelled = markPassages(index, "section:" + t.id, heading, flat, conflictRecords, item.meeting_id, t.text);
        if (before !== undefined) lines.push(`  MINUTES OR REPORT TEXT FROM THIS MEETING (section:${t.id}): the same text as given under ITEM ${before}.`);
        else { shown.set(t.id, item.id); lines.push(`  MINUTES OR REPORT TEXT FROM THIS MEETING (section:${t.id}; may concern other items): ${labelled}`); }
      }
    }
    if (motions.some(m=>m.agenda_item_id===item.id)||sections.some(s=>s.agenda_item_id===item.id)|| matched) covered.add(item.id);
    else lines.push("  (no minutes, motions or reports found for this item)");
    out.push(lines.join("\n"));
  }
  const text = out.join("\n\n");
  if (text.length > RECORD_LIMIT) throw new Error(`The records behind this page are ${text.length.toLocaleString()} characters, more than the review model can read at once.`);
  return { text, covered, meetingIds, descriptions: new Map(items.filter(i => i.plain_english_summary).map(i => [i.id, i.plain_english_summary])) };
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

/** The statements a page makes and the records behind them, for a topic, a meeting or an address page. Null when the
 * path is another kind of page, or names a topic, meeting or address that doesn't exist. */
export async function claimsAndRecords(supabase: SupabaseClient, path: string, page?: ReadPage | PageEntry[]): Promise<{ claims: Claim[]; records: string; uncovered?: number; chronology?: string; matterId?:number; meetingIds?: number[];
  propertyAddress?: string; contexts?: Map<string, string>; passages?: PropertyPassages; scopes?: Map<string,PropertyScope>; incomplete?: string[]; propertyConflicts?: PageFlag[] } | null> {
  const topic = path.match(/^\/matters\/([^/]+)$/)?.[1];
  const meeting = path.match(/^\/meetings\/([^/]+)$/)?.[1];
  const address = path.match(/^\/properties\/([^/]+)$/)?.[1];
  if (address) return propertyEvidence(supabase, address, page);
  if (topic) {
    const { data: m, error: readError } = await supabase.from("matters").select("id, title, identifier, plain_english_summary, meta").eq("slug", topic).maybeSingle();
    if (readError) throw new Error("Could not load the topic");
    if (!m) return null;
    const meta = (m.meta || {}) as Record<string, any>;
    const ownIds = await topicItemIds(supabase, m.id);
    const mentions = await fetchAll<{agenda_item_id:number}>((from,to)=>supabase.from("matter_links").select("agenda_item_id")
      .eq("matter_id",m.id).eq("kind","mention").eq("hidden",false).not("agenda_item_id","is",null).order("id").range(from,to));
    const ids = [...new Set([...ownIds,...mentions.map(x=>x.agenda_item_id)])];
    const claims: Claim[] = [
      ...sentences(m.plain_english_summary || "").map((t, i) => ({ id: `summary-${i}`, key: null, text: `Summary: ${t}` })),
      ...(meta.status_line ? [{ id: "status", key: null, text: `Where it stands: ${meta.status_line}` }] : []),
    ];
    const [records, bylaws, sources] = await Promise.all([itemRecords(supabase, ids), bylawRecords(supabase, m.id), sourcesFor(supabase, { matterId: m.id })]);
    // Only statements there's something to check against: a line about an item with no records is left alone,
    // and the summary and status only when at least one item has records.
    const checkable = claims.slice();
    if (page) {
      checkable.push(...visibleAgendaClaims(Array.isArray(page) ? page : page.entries, new Set(ids), undefined,
        { headlines: meta.timeline_headlines, descriptions: records.descriptions }));
      if (!Array.isArray(page)) checkable.push(...visibleBadgeClaim(page));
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
    let history="", neighborhood="", historyIncomplete=false;
    const candidates: CandidateRecord[] = [];
    // Use only subject metadata, not model-written descriptions, to select the
    // legislative identifiers. Keep the quick pass bounded; mark omissions.
    const identifiers = legislativeIdentifiers([m.identifier, m.title].filter(Boolean).join("\n"));
    const keys = identifiers.slice(0, 8);
    if(story){
      const mids = records.meetingIds;
      const outline=mids.length?await fetchAll<any>((from,to)=>supabase.from("agenda_items")
        .select("id,meeting_id,item_order,title,matter_id,meetings(meeting_date)").in("meeting_id",mids).order("meeting_id").order("item_order").order("id").range(from,to)):[];
      // Agenda numbers are text: 9.5, 10, 11, not 10, 11, 9.5.
      const order = new Intl.Collator("en", { numeric: true });
      outline.sort((a, b) => a.meeting_id - b.meeting_id || order.compare(a.item_order, b.item_order) || a.id - b.id);
      const adjacent=new Set<number>();
      for(const [i,a] of outline.entries()){
        if(ids.includes(a.id)){
          for(const b of [outline[i-1],outline[i+1]])if(b?.meeting_id===a.meeting_id&&!ids.includes(b.id))adjacent.add(b.id);
        }else if(/official recorded motions|^bylaws?$/i.test(a.title??""))adjacent.add(a.id);
      }
      if(adjacent.size){
        const neighbors=await fetchAll<any>((from,to)=>supabase.from("motions").select("id,agenda_item_id,text_content,result")
          .in("agenda_item_id",[...adjacent]).order("id").range(from,to));
        const minutes=await fetchAll<any>((from,to)=>supabase.from("document_sections").select("id,agenda_item_id,section_title,section_text,documents!inner(category)")
          .in("agenda_item_id",[...adjacent]).ilike("documents.category","%minut%").order("id").range(from,to));
        const dates = new Map(outline.map(i => [i.id, (Array.isArray(i.meetings) ? i.meetings[0] : i.meetings)?.meeting_date]));
        const titles = new Map(outline.map(i => [i.id, i.title as string | null]));
        for (const motion of neighbors) candidates.push({ ref: "motion:" + motion.id, date: dates.get(motion.agenda_item_id),
          text: motion.text_content, result: motion.result, title: titles.get(motion.agenda_item_id) });
        for (const section of minutes) candidates.push({ ref: "section:" + section.id, date: dates.get(section.agenda_item_id),
          text: section.section_text });
        neighborhood = "SAME-MEETING NEIGHBOR ITEMS (index only, not evidence): " +
          JSON.stringify(outline.filter(a => adjacent.has(a.id)).map(({ id, title, meeting_id }) => ({ id, title, meeting_id })));
        reviewTrace("meeting-neighbors",{matterId:m.id,meetingIds:mids,itemIds:[...adjacent],motionIds:neighbors.map(x=>x.id),sectionIds:minutes.map(x=>x.id)});
      }
    }
    if(story){
      if(keys.length){
        const tool=await createMatterTools(supabase,m.id);
        const blocks=await Promise.all(keys.map(identifier=>tool.call("history",{identifier, includeMotionText: true}) as Promise<any>));
        historyIncomplete=identifiers.length > keys.length || blocks.some(b=>b.incomplete||b.next);
        const sections = new Map<number, string>();
        // A motion found by the bylaw's number is read under the title of the item it is filed under, as everywhere
        // else: that title prints the stage, and a FIRST READING title over a motion to adopt is not an adoption.
        const found = blocks.flatMap(b => b.rows).filter((row: any) => row.kind === "motions" && row.motionText && !ids.includes(Number(row.item?.split(":")[1])));
        const filedUnder = [...new Set(found.map((row: any) => Number(row.item?.split(":")[1])).filter(Boolean))];
        const filedTitles = new Map((filedUnder.length ? await fetchAll<{ id: number; title: string | null }>((from,to) => supabase.from("agenda_items")
          .select("id,title").in("id", filedUnder).order("id").range(from,to)) : []).map(i => [i.id, i.title]));
        for (const row of blocks.flatMap(b => b.rows)) {
          if (ids.includes(Number(row.item?.split(":")[1]))) continue;
          if (row.kind === "motions" && row.motionText) candidates.push({ ref: row.ref, date: row.date, text: row.motionText, result: row.result,
            title: filedTitles.get(Number(row.item?.split(":")[1])) });
          if (row.kind === "minutes" && row.date && /^section:\d+$/.test(row.ref) && !records.text.includes(`(${row.ref};`)) {
            sections.set(Number(row.ref.slice(8)), row.date);
          }
        }
        if (sections.size) {
          const idsToRead = [...sections.keys()].slice(0, 24);
          const rows = await fetchAll<{ id: number; section_text: string }>((from,to) => supabase.from("document_sections")
            .select("id,section_text").in("id", idsToRead).order("id").range(from,to));
          if (rows.length < sections.size) historyIncomplete = true;
          for (const row of rows) candidates.push({ ref: "section:" + row.id, date: sections.get(row.id)!, text: row.section_text });
        }
        history="IDENTIFIER SEARCH (index only, not evidence): " + JSON.stringify(blocks.map(b =>
          b.rows.map(({ ref, date, title, item }: any) => ({ ref, date, title, item }))));
        reviewTrace("identifier-history",{matterId:m.id,totals:blocks.map(b=>b.totals),refs:blocks.flatMap(b=>b.rows?.map((r:any)=>r.ref)??[]),incomplete:blocks.some(b=>b.incomplete||b.next)});
      }
    }
    const crossFiled = crossFiledEvidence(keys, candidates);
    historyIncomplete ||= crossFiled.incomplete;
    const chronology = [records.text, reports, laterText(later), crossFiled.text, neighborhood, history].filter(Boolean).join("\n\n");
    const uncovered = (page && !Array.isArray(page) ? page.entries.filter(e =>
      /^agenda-\d+$/.test(e.key) && !records.covered.has(Number(e.key.slice(7)))).length : 0) + Number(historyIncomplete);
    if(chronology.length>RECORD_LIMIT) throw new Error("Expanded matter records exceed the review record limit");
    reviewTrace("retrieval",{matterId:m.id,own:ownIds.length,mentions:mentions.length,covered:records.covered.size,uncovered});
    const about = instruments([m.identifier, m.title].filter(Boolean).join("\n"));
    if (about.length) for (const claim of checkable) claim.about = about;
    const whole = [m.title, m.identifier].filter(Boolean).join(" · ");
    if (whole) for (const claim of checkable) if (claim.key === null) claim.topic = whole;
    return { matterId:m.id, meetingIds: records.meetingIds, claims: checkable, uncovered, chronology: story ? chronology : undefined,
      records: [chronology, bylaws, sourceRecordLines(sources)].filter(Boolean).join("\n\n") };
  }
  if (meeting) {
    const { data: mt } = await supabase.from("meetings").select("id, meta").eq("slug", meeting).maybeSingle();
    if (!mt) return null;
    const list = await fetchAll<any>((from, to) => supabase.from("agenda_items").select("id, title, plain_english_summary").eq("meeting_id", mt.id).order("id").range(from, to));
    const bullets = ((mt.meta as any)?.highlights?.bullets || []) as string[];
    const claims: Claim[] = [
      ...bullets.map((t, i) => ({ id: `highlight-${i}`, key: null, text: `Meeting highlight: ${t}` })),
      ...list.filter((i) => i.plain_english_summary).map((i) => ({ id: `item-${i.id}`, key: `item-${i.id}`, text: `Summary of item ${i.id}: ${i.plain_english_summary}`,
        ...(instruments(i.title).length ? { about: instruments(i.title) } : {}) })),
    ];
    const records = await itemRecords(supabase, list.map((i) => i.id));
    const checkable = claims.filter((c) => c.id.startsWith("item-") ? records.covered.has(Number(c.id.slice(5))) : records.covered.size > 0);
    return { claims: checkable, records: records.text };
  }
  return null;
}

/** The prompt that compares a page's statements with the records behind them. */
export function verifyPrompt(claims: Claim[], records: string, guidance = "") {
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
purpose and outcome. Quote the record's words in "source" whenever you can. A factual supported verdict requires a direct
quotation establishing this exact subject, date and action. Do not infer outcomes from neighbouring items
or a proposal. When a general explanatory statement has no quote, leave source null; it will remain
unverified rather than be flagged for removal.
A certified DATED BYLAW line is the bylaw's own record of its readings and adoption: it outranks a motion's wording
in the minutes (a "first reading" motion on the day the signed bylaw says it was adopted means it was adopted), so a
statement that the bylaw was adopted on that date is supported, and one that it only got a first reading is
contradicted. A BYLAW COPY without certified dates is not evidence of adoption.
A SOURCE line is from outside Council's record: the City's own publication, or someone else's report (it says who).
It supports only a statement that carries that attribution ("Victoria News reported the City paid about $2.2M";
"the City said in a news release…"): the same fact stated as Council's own doing, with no attribution, is
not_in_record. A City publication is the City speaking and may be relied on as its own words.${guidance ? `\n${guidance}` : ""}

STATEMENTS
${claims.map((c) => `[${c.id}]${c.context ? ` (about CONTEXT ${c.context})` : ""} ${c.text}`).join("\n")}

RECORDS
${records}`;
}

/** Flags for the page's statements that its records don't back. Empty when the page has no checkable statements. */
export async function verifyAgainstRecords(supabase: SupabaseClient, path: string, page?: ReadPage | PageEntry[], coverage?: VerifyCoverage): Promise<PageFlag[]> {
  if (coverage) delete coverage.propertyFinding;
  const shown = page && !Array.isArray(page) ? page : null;
  const matter = path.startsWith("/matters/") ? shown : null;
  const warnings = new Set<string>();
  const warn = (why: string) => {
    warnings.add(why);
    if (coverage) coverage.warning = [...warnings].join(" ");
  };
  // Leave room for the reader in parallel, final citation gate and the
  // snapshot/save inside the local worker's 30-minute subprocess limit.
  const addressDeadline = path.startsWith("/properties/") && getAiRequestContext()?.staffStudio?.local
    ? Date.now() + 27 * 60_000 : undefined;
  const addressSignal = addressDeadline === undefined ? undefined : AbortSignal.timeout(Math.max(1, addressDeadline - Date.now()));
  const input = verifiedNoun(path) ? await claimsAndRecords(supabase, path, page) : null;
  const state = verifyInputState(path, input);
  if (coverage) coverage.state = state;
  reviewTrace("verify_input", { path, state, claims: input?.claims.length ?? 0, contexts: input?.contexts ? [...input.contexts.keys()] : null, incomplete: input?.incomplete ?? [] });
  const stopped = notComparedReason(path, state);
  if (stopped || !input) {
    if (input?.contexts && input.incomplete?.length) warn(`Not every record could be read: ${input.incomplete.join("; ")}.`);
    else if (stopped) warn(stopped);
    return input?.propertyConflicts ?? [];
  }
  // Known gaps in what was retrieved: the comparison still runs, and the result is never reported as complete.
  if (input.incomplete?.length) warn(`Not every record could be read: ${input.incomplete.join("; ")}.`);
  const events = input.chronology ? await extractEvents(input.chronology, () => warn("Couldn’t verify every outcome against a source passage.")) : [];
  if (input.uncovered || (input.chronology && !events.length)) {
    if (!warnings.size) warn("Couldn’t verify every outcome from the available records.");
  }
  const gaps = matter && events.length ? await compareEvents(events, matter) : [];
  const prompt = verifyPrompt(input.claims, input.records, input.contexts ? PROPERTY_VERIFY_GUIDANCE : "");
  const result = await getAiClient().json({ stage: "verify", prompt, schema: input.passages ? AddressSchema : VerifySchema, schemaName: "page_verify", signal: addressSignal });
  const address = !!input.contexts;
  const checked = new Set(result.data.verdicts.map(v => v.id));
  if (checked.size !== result.data.verdicts.length || checked.size !== input.claims.length ||
      input.claims.some(c => !checked.has(c.id))) {
    if (getAiRequestContext()?.staffStudio) throw new Error("Studio did not verify every statement");
    if (address) warn("The verifier did not return one verdict per claim.");
  }
  reviewTrace("page_verify", result.data.verdicts.map(({ id, verdict }) => ({ id, verdict })));
  const byId = new Map(input.claims.map((c) => [c.id, c]));
  const supported = result.data.verdicts.filter(v => v.verdict === "supported" && byId.has(v.id));
  /** The records a statement may be proved or corrected from. */
  const ownRecord = (claim: Claim) => {
    // An item-specific assertion may not borrow a quote from an unrelated
    // neighbour or from another year's record. The blind gate also sees the
    // exact passage and has to establish its relation to the claim.
    const itemId = claim.key?.match(/^(?:agenda|mention|background|item)-(\d+)$/)?.[1];
    // On an address page a statement is proved from its own proposal's records, never another's.
    if (input.contexts) {
      // Selection labels are not evidence for the legacy verbatim-quote path.
      const scope = claim.context ? input.contexts.get(claim.context) ?? "" : input.records;
      return withoutPassageLabels(scope);
    }
    if (!itemId) return input.records;
    const block = input.records.split(/(?=^(?:ITEM|MOTION|SECTION) \d+ \(|^REPORT \d+ \(|^DATED BYLAW |^BYLAW COPY |^SOURCE )/m)
      .find(block => block.startsWith("ITEM " + itemId + " (")) ?? "";
    // Minutes that name two items of one meeting are printed in full under the first and pointed to from the second.
    // They are the second item's record as well, so a quote from them is looked for there too.
    return block.replace(/^  MINUTES OR REPORT TEXT FROM THIS MEETING \(section:(\d+)\): the same text as given under ITEM \d+\.$/gm, (pointer, id) =>
      input.records.split("\n").find(line => line.startsWith(`  MINUTES OR REPORT TEXT FROM THIS MEETING (section:${id};`)) ?? pointer);
  };
  const select = (claim: Claim, ids: string[], phase: "initial" | "research" | "final", index = input.passages!) => {
    let issue: SelectionIssue | undefined;
    const parts = citedPassages(index, claim.context, ids, problem => { issue = problem; },input.propertyAddress);
    // Previously [] in the trace hid the difference between a missing,
    // malformed, ambiguous or out-of-scope selector. Never log arbitrary text.
    if (issue) reviewTrace("citation_selection", { id: claim.id, phase, ...issue });
    return { parts, issue };
  };
  const firstCited: CitationQuestion[] = supported.map(v => {
    const claim = byId.get(v.id)!;
    const ids = (v as { citations?: string[] }).citations;
    const parts = input.passages && ids?.length ? select(claim, ids, "initial").parts : undefined;
    return { id: v.id, claim: claim.text, quote: v.source, record: ownRecord(claim), relation: "supports" as const,
      subject: subjectOf(claim), decision: claim.decision, timeline: claim.timeline, omnibus: claim.omnibus, property: !!input.contexts, propertyAddress:input.propertyAddress, siteIdentity:!parts&&v.source?siteIdentityFor(input.passages?.get(claim.context??""),v.source,undefined,input.propertyAddress):undefined, ...(parts ? { parts } : {}) };
  });
  const citationSession: CitationSession = {actionScopes:new Map(),assessed:new Set()};
  const initialCitationFailures = new Set<string>();
  const researchFailures = new Set<string>();
  const initialSupport = await checkCitations(firstCited, addressSignal, address ? id => initialCitationFailures.add(id) : undefined,citationSession);
  // Statements whose quoted proof is a record that disagrees with itself (a FIRST READING title over a carried motion
  // to adopt). The rule refused it; a search may still find the step in a record that is clear.
  const contested = new Map(firstCited.flatMap(q => { const why = contestedStep(q); return why ? [[q.id, why] as const] : []; }));
  // Statements whose quoted proof is a heading for their bylaw over a motion on another bylaw. Refused the same way.
  const misheaded = new Map(firstCited.flatMap(q => { const why = otherBylawHeading(q); return why ? [[q.id, why] as const] : []; }));
  const priority = (v: { id: string; verdict: string }) => v.verdict === "contradicted" ? 0 : v.verdict === "not_in_record" || contested.has(v.id) || misheaded.has(v.id) ? 1 : v.verdict === "cannot_check" ? 2 : 3;
  const pending = result.data.verdicts.filter(v => byId.has(v.id) && initialSupport.get(v.id) !== "states")
    .sort((a,b) => priority(a)-priority(b));
  // Give every unsupported address claim a chance to research under a
  // shared wall clock (four is concurrency, not coverage). Leave the
  // existing topic/meeting budget untouched; those have different tools.
  const local = !!getAiRequestContext()?.staffStudio?.local;
  const budget = address && local ? Math.max(0, Math.min(12 * 60_000, addressDeadline! - Date.now() - 240_000)) : 120_000;
  const deadline = Date.now() + budget;
  const signal = AbortSignal.timeout(budget);
  const attempted = new Set<string>();
  const interrupted = new Set<string>();
  const expired = () => signal.aborted || Date.now() >= deadline;
  const findings = await mapLimit(pending, 4, async (v) => {
    if (expired()) return { finding: null, record: "" };
    attempted.add(v.id);
    // A recovered lookup must not taint a different claim's completed research.
    const researchFailed = address ? () => { researchFailures.add(v.id); } : undefined;
    const claim = byId.get(v.id)!;
    const itemId = Number(claim.key?.match(/^(?:agenda|mention|background|item|step)-(\d+)$/)?.[1]) || undefined;
    const entry = shown?.entries.find(e => e.key === claim.key)?.text;
    // An address page's statement is proved from its own context; its lead, from any context of that address.
    const own = !input.contexts ? null : claim.context ? input.contexts.get(claim.context) ?? "" : input.records;
    const matterId = input.matterId ?? (Number(claim.context?.match(/^matter-(\d+)$/)?.[1]) || undefined);
    try {
      // Supply the actual in-scope records, not just a path and a search engine. A
      // compound claim can need both a motion and its report, or two different votes.
      const reader = input.passages && input.scopes ? sectionReader(input.passages,input.scopes,claim.context) : undefined;
      const rejected = address && firstCited.find(q => q.id === claim.id);
      const refused = rejected && differentFile(rejected);
      const context = own && input.passages ? `
Use these primary documents first, then search and read for any gaps. A claim about completed work
or a sale requires explicit proof of completion; intention, an agreement or a vote alone is not enough.
${refused ? "Recheck file identity: " + refused + "." : ""}
Each primary passage runs from [cite ID] through [end ID]. Never use a label next to another vote.
If supported, put the IDs of ALL required [cite ID] passages in finding.citations as an array
(e.g. ["motion:123", "section:456/1"]). Never put them only in explanation. Use ref and quote
only for a single ordinary record without labels, otherwise null. If one source establishes
only the decision, include additional passages for the proposal’s specific terms. For a numbered
vote, include the minutes or report identifying that exact bylaw and address. Different files in
a single meeting are not proof of each other. A proposal is not proof of a later vote.
Include the specific building, use, dates and measurements, not only the permission or motion.
The displayed passages will be read independently. For a contradiction give one ordinary record ref
and its exact quote. Do not splice words together. Use not_found if proof is missing.
THE ENTRY'S OWN RECORDS:
${own}` : "";
      const finding = await research(supabase,
        `Does the City's record support this statement on ${path}: "${claim.text}"?`,
        "Find the dated record for this exact claim. A missing passage is not a contradiction." + context + topicScope(claim.topic),
        address && local ? 6 : 2, signal, CHECK_STATEMENT, deadline, {
          matterId, meetingIds: input.meetingIds, itemId, entry, labelledPassages: !!context, onIncomplete: researchFailed,
          openSection: reader?.open,
          selectionError: context ? candidate => {
            const ids = researchSelectors(candidate);
            if (!ids) {
              if (candidate.ref && candidate.quote) return;
              reviewTrace("citation_selection", { id: claim.id, phase: "research", reason: "missing" });
              return "Missing selectors or a single record with an exact quotation.";
            }
            const { parts, issue } = select(claim, ids, "research", reader?.index);
            if (issue) return `Selector ${issue.selector} was rejected (${issue.reason}). Use a labelled passage in this proposal, including the /number for sections.`;
            const q: CitationQuestion = { id: claim.id, claim: claim.text, subject: subjectOf(claim),
              quote: null, record: "", parts, relation: "supports", property: true, propertyAddress:input.propertyAddress, decision: claim.decision, timeline: claim.timeline, omnibus: claim.omnibus };
            const mismatch = differentFile(q);
            if (!mismatch) return;
            const refs = parts.map(p => p.selector);
            reviewTrace("citation_selection", { id: claim.id, phase: "research", reason: "different_file", refs });
            return `The set [${refs.join(", ")}] was rejected: ${mismatch}.`;
          } : undefined,
        });
      if (expired()) { interrupted.add(v.id); return { finding: null, record: "" }; }
      const ids = finding.verdict === "supported" ? researchSelectors(finding) : undefined;
      if (input.passages && ids) {
        const { parts } = select(claim, ids, "final", reader?.index);
        return { finding, record: "", parts };
      }
      if (!finding.ref || !finding.quote || finding.verdict === "not_found") return { finding, record: "" };
      // The search may roam; what it cites must still be one of this statement's own records. A record from
      // another proposal, another address or a closed meeting is dropped, and the statement stays unverified.
      const refs = finding.ref.split(/[;,\s]+/).filter(ref => /^[a-z]+:\d+(?::[\d.]+)?$/.test(ref))
        .filter(ref => own === null || refInContext(ref, own)).slice(0,4);
      if (own !== null && !refs.length) return { finding: { ...finding, verdict: "not_found" as const }, record: "" };
      const cited = await Promise.all(refs.map(async ref => {
        const read = researchFailed ? readRecord(supabase, ref, researchFailed) : readRecord(supabase, ref);
        return { ref, record: await read.catch(() => { researchFailed?.(); return ""; }) };
      }));
      if (expired()) { interrupted.add(v.id); return { finding: null, record: "" }; }
      const match = cited.find(r => quoteBacked(finding.quote, r.record));
      return { finding: match ? { ...finding, ref: match.ref } : finding, record: match?.record || "", recordRef: match?.ref };
    } catch {
      if (expired()) interrupted.add(v.id);
      else researchFailed?.();
      return { finding: null, record: "" };
    }
  });
  const questions: CitationQuestion[] = findings.flatMap(({ finding, record, recordRef, parts }, i) => {
    if (!finding || finding.verdict === "not_found") return [];
    const v = pending[i];
    const proof: CitationQuestion = { id: v.id, claim: byId.get(v.id)!.text, subject: subjectOf(byId.get(v.id)!), decision: byId.get(v.id)!.decision, timeline: byId.get(v.id)!.timeline, omnibus: byId.get(v.id)!.omnibus,
      relation: finding.verdict === "contradicted" ? "contradicts" : "supports",
      // What a topic-wide statement is about goes to the blind judge only with a record offered against it.
      ...(finding.verdict === "contradicted" && byId.get(v.id)!.topic ? { topic: byId.get(v.id)!.topic } : {}),
      quote: finding.quote, record, recordRef, heading: record.split("\n")[0], parts, property: address, propertyAddress:input.propertyAddress,
      siteIdentity:!parts&&finding.quote?siteIdentityFor(input.passages?.get(byId.get(v.id)!.context??""),finding.quote,record.split("\n")[0],input.propertyAddress):undefined,
      // The read tool may return the unattached section on its own. The
      // agenda title/motion conflict still applies to that exact source.
      conflictRecords: !parts && finding.ref ? linkedLooseItemRecords(withoutPassageLabels(input.records), finding.ref) : [] };
    // The original verify model wrote a fix before research had even started. It must independently
    // follow from the verified contradictory source, not simply inherit the earlier suggestion.
    return [proof, ...(finding.verdict === "contradicted" && v.fix ? [{
      ...proof, id: v.id + ":fix", relation: "correction" as const,
      claim: `Original statement: ${byId.get(v.id)!.text}. Correction: ${v.fix}`,
    }] : [])];
  });
  // The search found nothing, but the first reading had already quoted a carried vote from the statement's own
  // records against it (an adoption in unattached minutes, beside a status that says "one step from final
  // approval"). That citation is kept when it is exact: the motion's words with its printed result, read by rule as
  // a decision on a named bylaw or file, found in one record of the statement's own. It then faces the same blind
  // judge as a search's citation, for the contradiction and for the fix. Anything less stays unverified as before.
  const firstReading = new Map<string, { quote: string; ref: string | null; explanation: string }>();
  for (const [i, v] of pending.entries()) {
    const found = findings[i].finding;
    if ((found && found.verdict !== "not_found") || v.verdict !== "contradicted" || !v.source) continue;
    const claim = byId.get(v.id)!;
    const proof: CitationQuestion = { id: v.id, claim: claim.text, subject: subjectOf(claim), decision: claim.decision, timeline: claim.timeline, omnibus: claim.omnibus, relation: "contradicts", ...(claim.topic ? { topic: claim.topic } : {}), property:address, propertyAddress:input.propertyAddress, siteIdentity:siteIdentityFor(input.passages?.get(claim.context??""),v.source,undefined,input.propertyAddress),quote: v.source, record: ownRecord(claim) };
    if (!carriedDecision(proof, claim.about)) continue;
    firstReading.set(v.id, { quote: v.source, ref: citationRef(proof), explanation: v.reason });
    questions.push(proof, ...(v.fix ? [{ ...proof, id: v.id + ":fix", relation: "correction" as const,
      claim: `Original statement: ${claim.text}. Correction: ${v.fix}` }] : []));
  }
  const finalCitationFailures = new Set<string>();
  const proofs = await checkCitations(questions, addressSignal, address ? id => finalCitationFailures.add(id) : undefined,citationSession);
  // A completed second adjudication supersedes a failed first one,
  // irrespective of whether the evidence supports the claim. A second
  // failed call or no new finding is still an execution gap.
  if (finalCitationFailures.size || [...initialCitationFailures].some(id => !proofs.has(id) || !citationSession.assessed?.has(id))) {
    warn("Independent citation verification did not finish.");
  }
  // A conflict can first surface in a follow-up, not just in the initial citations.
  if (address) for (const q of questions) {
    const conflict = contestedStep(q);
    const heading = otherBylawHeading(q);
    if (conflict) contested.set(q.id, conflict);
    if (heading) misheaded.set(q.id, heading);
  }
  if (addressSignal?.aborted && questions.length) warn("The overall check time limit interrupted independent citation verification.");
  const flags: PageFlag[] = pending.flatMap<PageFlag>((v, i) => {
    const claim = byId.get(v.id)!;
    const kept = firstReading.get(v.id);
    const found = kept ? { verdict: "contradicted" as const, ...kept } : findings[i].finding;
    const verified = proofs.get(v.id) === "states";
    reviewTrace("research_verdict", { id: v.id, verdict: found?.verdict ?? "not_found", verified, ref: found?.ref ?? null, ...(kept ? { from: "first_reading" } : {}) });
    if (verified && found?.verdict === "supported") return [];
    const contradicted = verified && found?.verdict === "contradicted";
    if (!contradicted) return [];
    const explanation = found.explanation;
    return [{
      key: claim.key, problem: "unsupported" as const, verdict: null,
      ...(v.fix && proofs.get(v.id + ":fix") === "states" ? { fix: v.fix } : {}),
      reason: `Contradicted by the record: ${explanation} The record says: “${found.quote}”${found.ref ? ` (${found.ref})` : ""}.`,
      excerpt: claim.text,
      research: { verdict: "contradicted" as const, explanation, quote: found.quote, ref: found.ref, verified: true },
    }];
  });
  const unverified = pending.filter(v => proofs.get(v.id) !== "states").length;
  // A later, independently established fact resolves earlier failed retrieval on that claim.
  // Another claim's failure is still incomplete, as is any missing independent citation verdict.
  if ([...researchFailures].some(id => proofs.get(id) !== "states")) warn("A follow-up search or record read did not finish.");
  // Say why, when a statement stays unverified because its record disagrees with itself: a count alone reads as
  // "not looked at", and this one needs a person to read the minutes.
  // Capture execution gaps before adding editorial findings to the same human-readable detail.
  const executionGap = warnings.size > 0 || state !== "compared";
  const unsettled = [...new Set(pending.filter(v => contested.has(v.id) && proofs.get(v.id) !== "states").map(v => contested.get(v.id)!))];
  if (unsettled.length) warn(`The record disagrees with itself and proves neither step (${unsettled.join("; ")}). An editor has to settle it.`);
  const mismatched = [...new Set(pending.filter(v => misheaded.has(v.id) && proofs.get(v.id) !== "states").map(v => misheaded.get(v.id)!))];
  if (mismatched.length) warn(`A heading names one bylaw and the motion under it another, which proves no step on the heading's bylaw (${mismatched.join("; ")}). An editor has to read the minutes.`);
  const missingVerdicts = input.claims.filter(c => !result.data.verdicts.some(v => v.id === c.id)).length;
  const checkedCount = input.claims.length - missingVerdicts;
  const skipped = pending.length - attempted.size;
  if (address && coverage && !executionGap && !missingVerdicts && !skipped && !interrupted.size && unverified) {
    coverage.propertyFinding = unsettled.length || mismatched.length
      ? { kind: "conflict" } : { kind: "notes", count: unverified };
  }
  reviewTrace("verification_coverage", { checked: checkedCount, researched: attempted.size, interrupted: interrupted.size, budgetSkipped: skipped, unverified: unverified + missingVerdicts, uncovered: input.uncovered ?? 0, warnings: [...warnings] });
  if (warnings.size || unverified || missingVerdicts) {
    const remaining = unverified + missingVerdicts;
    const count = input.claims.length;
    if (input.contexts && remaining) {
      // Show the actual words, not an implication that missing proof contradicts them.
      const unresolved = input.claims.filter(c => initialSupport.get(c.id) !== "states" && proofs.get(c.id) !== "states");
      const excerpts = unresolved.map(c => {
        // A generic status badge must name its topic; don't show just "Approved".
        const words = c.id.endsWith("-badge") ? c.text : subjectOf(c).split("\n", 1)[0];
        return "“" + (words.length > 180 ? words.slice(0, 179) + "…" : words) + "”";
      });
      const supported = count - remaining - flags.length;
      warn(`${supported} of ${count} ${count === 1 ? "claim" : "claims"} verified.` +
        (flags.length ? ` ${flags.length} contradicted by the records.` : "") +
        " Couldn’t verify: " + excerpts.join("; "));
    }
    if (skipped) warn(`The research time limit left ${skipped} without a follow-up.`);
    if (interrupted.size) warn(`The research time limit interrupted ${interrupted.size} follow-up ${interrupted.size === 1 ? "search" : "searches"} before a finding.`);
    if (!input.contexts || !remaining) warn(`Checked ${checkedCount} of ${count} submitted ${count === 1 ? "claim" : "claims"}` +
      (remaining ? `; ${remaining} ${remaining === 1 ? "remains" : "remain"} unverified.` : "."));
  }
  // Distinct verified discrepancies can share an entry key. Preserve them all.
  return [...(input.propertyConflicts || []), ...flags, ...gaps];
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
export async function recheckClaims(claims: Claim[], records: string, signal?: AbortSignal,
    address?: { propertyAddress?: string; contexts: Map<string,string>; passages: PropertyPassages }): Promise<Map<string, { verdict: string; reason: string }>> {
  if (!claims.length || !records) return new Map();
  const { data } = await getAiClient().json({ stage: "review",
    prompt: verifyPrompt(claims, records, address ? PROPERTY_VERIFY_GUIDANCE : ""),
    schema: address ? AddressSchema : VerifySchema, schemaName: "page_recheck", signal });
  const byId = new Map(claims.map(c => [c.id, c]));
  const proofs = await checkCitations(data.verdicts.flatMap(v => {
    const claim = byId.get(v.id);
    if (!claim || (v.verdict !== "supported" && v.verdict !== "contradicted")) return [];
    const scope = address && claim.context ? address.contexts.get(claim.context) ?? "" : records;
    const ids = (v as {citations?:string[]}).citations;
    const parts = address && v.verdict === "supported" && ids?.length
      ? citedPassages(address.passages,claim.context,ids,undefined,address.propertyAddress) : undefined;
    return [{
      id:v.id, claim:claim.text, quote:v.source, record:address ? withoutPassageLabels(scope) : scope,
      subject:subjectOf(claim), decision:claim.decision, timeline:claim.timeline, omnibus:claim.omnibus,
      property:!!address, propertyAddress:address?.propertyAddress, siteIdentity:!parts&&v.source?siteIdentityFor(address?.passages.get(claim.context??""),v.source,undefined,address?.propertyAddress):undefined, ...(parts ? {parts} : {}),
      relation:v.verdict === "supported" ? "supports" as const : "contradicts" as const,
    }];
  }), signal);
  return new Map(claims.map(c => {
    const vs = data.verdicts.filter(v => v.id === c.id);
    const v = vs.length === 1 ? vs[0] : null;
    return [c.id, v && proofs.get(c.id) === "states" ? { verdict: v.verdict, reason: v.reason } :
      { verdict: "cannot_check", reason: "The re-check could not establish this statement from a verified quotation." }];
  }));
}
