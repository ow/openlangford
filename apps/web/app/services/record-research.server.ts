import { PropertyCitations } from "./property-passages.server";
import { getAiRequestContext } from "./ai/usage-sink.server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { createMatterTools, InvalidSearchArguments, rankRecordHits, transcriptFigureCalls } from "./matter-tools.server";
import { reviewTrace } from "./review-trace.server";
import { embedQuery, getAiClient } from "./ai/index.server";
import { fetchAll } from "./page-verify.server";
import { completeVoteCounts } from "../lib/vote-coverage";
import { bylawRecordLine, readBylaw, searchBylaws } from "./bylaw-records.server";
import { readSource, searchSources } from "./sources.server";

/**
 * The City's records as a library the review model can research, not just the text pre-loaded beside a page. A
 * fact on a topic page often lives in a report filed under another meeting, the minutes of a committee, or what was
 * said on video. The model searches (full text across report sections, motions, agenda items, transcripts and the
 * City's annual reports), reads any hit in full, and finishes with what the record says and where.
 *
 * Search previews are only an index; a read always returns the whole record. Nothing is cut: when the research
 * would outgrow one request, the model is told so and must finish with what it has.
 */

export type RecordHit = { ref: string; kind: string; date: string | null; title: string; preview: string };

const PER_KIND = 8;
const RESEARCH_BUDGET = 400_000;  // characters of observations in one research session (about 100,000 tokens)
/** With less than this left before the caller's deadline, the next turn must give its finding: a turn carrying a
 * full session's reading takes up to about 13 s (ai_usage, 2026-11-08), and a turn the deadline cancels is wasted. */
const FINISH_MARGIN_MS = 15_000;

const quoteOf = (text: string, query: string) => {
  // A short preview around the first query word found, so the model can choose what to read.
  const flat = text.replace(/\s+/g, " ").trim();
  const words = query.toLowerCase().split(/\W+/).filter((w) => w.length > 3);
  const at = words.map((w) => flat.toLowerCase().indexOf(w)).filter((i) => i >= 0).sort((a, b) => a - b)[0] ?? 0;
  const start = Math.max(0, at - 150);
  return `${start > 0 ? "…" : ""}${flat.slice(start, start + 400)}${start + 400 < flat.length ? "…" : ""}`;
};
const meetingOf = (row: any) => (Array.isArray(row?.meetings) ? row.meetings[0] : row?.meetings) || {};

/** Full-text search across the City's records; previews only, `readRecord` returns the whole thing. */
export async function searchRecords(supabase: SupabaseClient, query: string, onIncomplete?: () => void): Promise<RecordHit[]> {
  const ts = { type: "websearch" as const, config: "english" };
  const [sections, motions, items, segments, pages, bylaws, sources] = await Promise.all([
    supabase.from("document_sections").select("id, agenda_item_id, section_title, section_text, documents(title, meetings(meeting_date))")
      .textSearch("text_search", query, ts).limit(PER_KIND),
    supabase.from("motions").select("id, text_content, result, meetings(meeting_date)").textSearch("text_search", query, ts).limit(PER_KIND),
    supabase.from("agenda_items").select("id, title, plain_english_summary, meetings(meeting_date)").textSearch("text_search", query, ts).limit(PER_KIND),
    supabase.from("transcript_segments").select("meeting_id, start_time, speaker_name, text_content, meetings(meeting_date)")
      .textSearch("text_search", query, ts).limit(PER_KIND),
    supabase.from("public_report_pages").select("report_id, page, content, public_reports(year, title)").textSearch("text_search", query, ts).limit(PER_KIND),
    searchBylaws(supabase, query, onIncomplete).catch(() => { onIncomplete?.(); return []; }),
    searchSources(supabase, query, onIncomplete).catch(() => { onIncomplete?.(); return []; }),
  ]);
  if (onIncomplete && [sections, motions, items, segments, pages].some(r => r.error)) onIncomplete();
  const hits: RecordHit[] = [];
  for (const s of sources) {
    hits.push({ ref: `source:${s.id}`, kind: s.origin === "city" ? "City publication outside the meeting record" : `news report (${s.publisher}), outside the meeting record`,
      date: s.happened_on, title: s.headline, preview: s.preview });
  }
  for (const b of bylaws) {
    hits.push({ ref: `bylaw:${b.id}`, kind: "bylaw copy (check whether dates and certification are present)", date: null,
      title: `Bylaw No. ${b.bylaw_number || "?"}: ${b.title || "untitled"}`, preview: bylawRecordLine(b) });
  }
  for (const s of (sections.data || []) as any[]) {
    const doc = Array.isArray(s.documents) ? s.documents[0] : s.documents;
    hits.push({ ref: `section:${s.id}`, kind: "report or minutes section", date: meetingOf(doc).meeting_date ?? null,
      title: `${doc?.title || "Document"}${s.section_title ? ` — ${s.section_title}` : ""}${s.agenda_item_id ? ` (filed under item:${s.agenda_item_id})` : ""}`,
      preview: quoteOf(s.section_text || "", query) });
  }
  for (const m of (motions.data || []) as any[]) {
    hits.push({ ref: `motion:${m.id}`, kind: "motion", date: meetingOf(m).meeting_date ?? null, title: `Motion (${m.result || "no result"})`,
      preview: quoteOf(m.text_content || "", query) });
  }
  for (const i of (items.data || []) as any[]) {
    hits.push({ ref: `item:${i.id}`, kind: "agenda item (title, and a model-written summary)", date: meetingOf(i).meeting_date ?? null,
      title: String(i.title || "").split("\n")[0], preview: quoteOf(`${i.title}. ${i.plain_english_summary || ""}`, query) });
  }
  for (const t of (segments.data || []) as any[]) {
    hits.push({ ref: `transcript:${t.meeting_id}:${t.start_time}`, kind: "meeting video transcript", date: meetingOf(t).meeting_date ?? null,
      title: `Said by ${t.speaker_name || "a speaker"} (speaker names are a machine's guess)`, preview: quoteOf(t.text_content || "", query) });
  }
  for (const p of (pages.data || []) as any[]) {
    const r = Array.isArray(p.public_reports) ? p.public_reports[0] : p.public_reports;
    hits.push({ ref: `report:${p.report_id}:${p.page}`, kind: "City annual report page", date: r?.year ? String(r.year) : null,
      title: `${r?.title || "Annual report"}, page ${p.page}`, preview: quoteOf(p.content || "", query) });
  }
  return rankRecordHits(hits,query);
}

/** The whole record behind a reference from `searchRecords` (or an item id), never an excerpt. */
export async function readRecord(supabase: SupabaseClient, ref: string, onIncomplete?: () => void): Promise<string> {
  const [kind, a, b] = ref.split(":");
  const id = Number(a);
  if (kind === "section" && Number.isSafeInteger(id)) {
    const { data, error } = await supabase.from("document_sections")
      .select("section_title, section_text, agenda_item_id, documents(title, meetings(meeting_date, title))").eq("id", id).maybeSingle();
    if (error) onIncomplete?.();
    if (!data) return `No record ${ref}.`;
    const doc = Array.isArray((data as any).documents) ? (data as any).documents[0] : (data as any).documents;
    return `${doc?.title || "Document"} (${meetingOf(doc).title || "meeting"}, ${meetingOf(doc).meeting_date || "date unknown"})` +
      `${data.agenda_item_id ? `, filed under agenda item ${data.agenda_item_id}` : ""}\n${data.section_title ? `${data.section_title}\n` : ""}${data.section_text}`;
  }
  if (kind === "motion" && Number.isSafeInteger(id)) {
    const { data, error } = await supabase.from("motions")
      .select("text_content, result, mover, seconder, meta, agenda_item_id, votes(person_id, vote), meetings(meeting_date, title), agenda_items(title)").eq("id", id).maybeSingle();
    if (error) onIncomplete?.();
    if (!data) return `No record ${ref}.`;
    const counts = completeVoteCounts(data as any);
    // The item's title goes on the heading line: it prints the stage ("(FIRST READING)"), which the motion's own
    // words do not. The citation gate never takes a heading line as a quote.
    const item = (Array.isArray((data as any).agenda_items) ? (data as any).agenda_items[0] : (data as any).agenda_items)?.title;
    return `Motion at ${meetingOf(data).title || "a meeting"} (${meetingOf(data).meeting_date || "date unknown"}), agenda item ${data.agenda_item_id}:${item ? ` ${String(item).replace(/\s+/g, " ").trim()}` : ""}\n` +
      `${data.text_content}\nRESULT: ${data.result || "not recorded"}${counts ? ` (vote ${counts.yes}–${counts.no})` : ""}` +
      `${data.mover ? `; moved by ${data.mover}` : ""}${data.seconder ? `, seconded by ${data.seconder}` : ""}`;
  }
  if (kind === "item" && Number.isSafeInteger(id)) {
    const { data: item, error } = await supabase.from("agenda_items")
      .select("title, meeting_id, discussion_start_time, discussion_end_time, meetings(meeting_date, title)").eq("id", id).maybeSingle();
    if (error) onIncomplete?.();
    if (!item) return `No record ${ref}.`;
    const [motions, sections] = await Promise.all([
      fetchAll<any>((from, to) => supabase.from("motions").select("id, text_content, result").eq("agenda_item_id", id).order("id").range(from, to)),
      fetchAll<any>((from, to) => supabase.from("document_sections").select("section_title, section_text, documents(title)")
        .eq("agenda_item_id", id).order("section_order").order("id").range(from, to)),
    ]);
    const transcript = item.discussion_start_time != null
      ? await transcriptText(supabase, item.meeting_id, item.discussion_start_time, item.discussion_end_time ?? item.discussion_start_time + 1800) : "";
    return [`Agenda item ${id}: ${item.title} (${meetingOf(item).title || "meeting"}, ${meetingOf(item).meeting_date || "date unknown"})`,
      ...motions.map((m) => `MOTION motion:${m.id}: ${m.text_content} | RESULT: ${m.result || "not recorded"}`),
      ...sections.map((s) => { const doc = Array.isArray(s.documents) ? s.documents[0] : s.documents;
        return `DOCUMENT ${doc?.title || ""}${s.section_title ? ` — ${s.section_title}` : ""}:\n${s.section_text}`; }),
      transcript ? `VIDEO TRANSCRIPT OF THE DISCUSSION (speaker names are a machine's guess):\n${transcript}` : ""].filter(Boolean).join("\n\n");
  }
  if (kind === "transcript" && Number.isSafeInteger(id)) {
    // The whole discussion the line belongs to: the agenda item whose window holds it, or the 30 minutes around it.
    const at = Number(b);
    const { data: items, error } = await supabase.from("agenda_items").select("id, title, discussion_start_time, discussion_end_time")
      .eq("meeting_id", id).not("discussion_start_time", "is", null).lte("discussion_start_time", at)
      .order("discussion_start_time", { ascending: false }).limit(1);
    if (error) onIncomplete?.();
    // An unfiled gap after a timed agenda item belongs to neither discussion.
    // Don't return the previous item's words in place of the actual search hit.
    const nearest = (items || [])[0] as any;
    const item = nearest && (nearest.discussion_end_time ?? nearest.discussion_start_time + 1800) > at ? nearest : null;
    const start = item?.discussion_start_time ?? Math.max(0, at - 900);
    const end = item ? (item.discussion_end_time ?? start + 1800) : at + 900;
    return `Transcript at meeting ${id}, ${at}s (speaker names are automatic, not proof of identity)` +
      (item ? ` · Discussion of agenda item ${item.id}: ${item.title}` : "") +
      `\n${await transcriptText(supabase, id, start, end)}`;
  }
  if (kind === "bylaw" && Number.isSafeInteger(id)) {
    return (await readBylaw(supabase, id, onIncomplete)) ?? `No record ${ref}.`;
  }
  if (kind === "source" && Number.isSafeInteger(id)) {
    const {data,error}=await supabase.from("sources").select("id").eq("id",id).eq("hidden",false).maybeSingle();
    if(error)throw error;
    if(!data)return `No record ${ref}.`;
    return (await readSource(supabase, id, onIncomplete)) ?? `No record ${ref}.`;
  }
  if (kind === "report" && Number.isSafeInteger(id)) {
    const { data, error } = await supabase.from("public_report_pages").select("content, public_reports(year, title)")
      .eq("report_id", id).eq("page", Number(b)).maybeSingle();
    if (error) onIncomplete?.();
    if (!data) return `No record ${ref}.`;
    const r = Array.isArray((data as any).public_reports) ? (data as any).public_reports[0] : (data as any).public_reports;
    return `${r?.title || "Annual report"} ${r?.year || ""}, page ${b}:\n${data.content}`;
  }
  return `Unknown reference ${ref}. Use a ref exactly as a search returned it, or item:<agenda item id>.`;
}

async function transcriptText(supabase: SupabaseClient, meetingId: number, start: number, end: number) {
  const rows = await fetchAll<any>((from, to) => supabase.from("transcript_segments").select("speaker_name, text_content")
    .eq("meeting_id", meetingId).gte("start_time", start).lt("start_time", end).order("start_time").range(from, to));
  return rows.map((r) => `${r.speaker_name || "Speaker"}: ${r.text_content}`).join("\n");
}

const StepSchema = z.object({
  thought: z.string().describe("One or two sentences: what you know so far and what you will look at next."),
  actions: z.array(z.object({
    type: z.enum(["search", "read", "meeting_outline"]),
    query: z.string().nullable().describe("For search: words to look for (names, numbers, addresses, bylaw numbers)."),
    ref: z.string().nullable().describe("For read: a ref exactly as a search returned it, or item:<agenda item id>."),
  })).describe("Searches and reads to run now, all at once (several are fine). Empty when you finish."),
  finding: z.object({
    verdict: z.enum(["supported", "contradicted", "not_found"]),
    quote: z.string().nullable().describe("The record's own words that support or contradict it, quoted exactly."),
    ref: z.string().nullable().describe("The ref those words came from."),
    explanation: z.string().describe("One plain sentence."),
  }).nullable().describe("Your answer, once you know it; null while you are still looking."),
});

// Only property checks have labelled primary passages. Keep the other
// research modes' single-record schemas unchanged.
const PropertyStep = StepSchema.extend({
  finding: StepSchema.shape.finding.unwrap().extend({ citations: PropertyCitations }).nullable(),
});

/** One research turn. A reply that doesn't parse is asked again. */
async function nextStep(prompt: string, signal?: AbortSignal, maxAttempts = 3, labelled = false): Promise<z.infer<typeof StepSchema> | z.infer<typeof PropertyStep>> {
  for (let attempt = 1; ; attempt++) {
    try {
      const { data } = await getAiClient().json({ stage: "review", prompt, schema: labelled ? PropertyStep : StepSchema, schemaName: "record_research", signal });
      return data;
    } catch (error) {
      if (attempt >= maxAttempts || signal?.aborted) throw error;
    }
  }
}

export type ResearchAnchor = {matterId?:number; itemId?:number; meetingId?:number; meetingIds?:number[]; entry?:string; labelledPassages?:boolean; onIncomplete?: () => void;
  /** Label a full, already scoped primary record, never a search result. */
  openSection?: (ref:string) => string | undefined;
  /** One chance, within the existing budget, to repair unresolvable primary passage IDs. */
  selectionError?: (finding: Pick<ResearchFinding, "citations" | "ref" | "quote">) => string | undefined;
};
export type ResearchFinding = { verdict: "supported" | "contradicted" | "not_found"; quote: string | null; ref: string | null;
  explanation: string; steps: number; citations?: string[] };

/** What a research session is for: the opening task and when to finish. The page check checks one statement; the fix
 * agent answers a question about a flagged entry (what Council decided, how a record relates to the topic). */
export type ResearchGoal = { task: string; finish: string };
export const CHECK_STATEMENT: ResearchGoal = {
  task: "check one statement",
  finish: "Finish when you know whether the record supports the statement.",
};

/** Reads the prefetch runs at most, and the most characters it reads: past that the model chooses what to read. */
const PREFETCH_READS = 6;
const PREFETCH_CHARS = 80_000;
const STREET = "(?:Road|Rd|Avenue|Ave|Street|St|Way|Place|Pl|Drive|Dr|Lane|Court|Crescent|Cres|Terrace|Parkway|Trail|Boulevard|Blvd|Highway|Hwy)";

/** The searches a first turn would run, from the question's own words: bylaw and file numbers, street addresses, the
 * topic's title, and the question by meaning. Exported for tests. */
export function prefetchQueries(question: string, context: string): string[] {
  const text = `${question}\n${context.split("\n")[0] ?? ""}`;
  const addresses = [...text.matchAll(new RegExp(`\\b(\\d{2,5}(?:-\\d{2,5})?\\s+[A-Z][a-z]+(?:\\s+[A-Z][a-z]+)?\\s+${STREET})\\b`, "g"))].map((m) => m[1]);
  const files = [...text.matchAll(/\b([A-Z]{1,4}\d{2}-\d{3,4}|\d{4}-\d{2}-\d{3,6}(?:-\d+)?)\b/g)].map((m) => m[1]);
  const bylaws = [...text.matchAll(/\bBylaw\s+No\.?\s*(\d{3,4})\b/gi)].map((m) => m[1]);
  const title = context.match(/^This is the topic page \S+ \("(.+?)"\)/)?.[1]?.replace(/[^\w\s-]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
  // The most specific words first (an address, a file number), then bylaw numbers, then the topic's title; four at most.
  const specific = [...new Set([...addresses, ...files, ...bylaws])].slice(0, title ? 3 : 4);
  return [...specific, ...(title ? [title] : [])];
}

/** Turn 0 of a research session: the searches from `prefetchQueries`, a search by meaning over report and minutes
 * sections and motions, and the most promising records read in full (sections, motions and signed bylaws first;
 * agenda items, which carry transcripts, are left for the model to ask for). Never cuts a record: it stops adding
 * reads at PREFETCH_CHARS. */
export async function prefetch(supabase: SupabaseClient, question: string, context: string, tools?: Awaited<ReturnType<typeof createMatterTools>> | null, onIncomplete?: () => void, openSection?: ResearchAnchor["openSection"]): Promise<{ log: string; used: number; read: string[] }> {
  const queries = prefetchQueries(question, context);
  const [searches, embedding] = await Promise.all([
    Promise.all(queries.map(async (q) => {
      if(!tools) return {q,hits:await searchRecords(supabase,q,onIncomplete),coverage:"Legacy search; totals unavailable."};
      const r:any=await tools.call("search",{query:q});
      reviewTrace("prefetch-search",{totals:r.totals,refs:r.rows?.map((x:any)=>x.ref),incomplete:r.incomplete||Boolean(r.next)});
      return {q,hits:r.rows as RecordHit[],coverage:JSON.stringify({totals:r.totals,next:r.next,incomplete:r.incomplete})};
    })),
    getAiRequestContext()?.staffStudio ? null : embedQuery(question.slice(0, 2000), onIncomplete).catch(() => { onIncomplete?.(); return null; }),
  ]);
  const byMeaning: RecordHit[] = [];
  if (embedding) {
    const params = { query_text: question.slice(0, 500), query_embedding: JSON.stringify(embedding), match_count: 6, full_text_weight: 1, semantic_weight: 1, rrf_k: 50 };
    const [sections, motions] = await Promise.all([
      supabase.rpc("hybrid_search_document_sections", params).then((r) => { if (r.error) onIncomplete?.(); return (r.data || []) as any[]; }, () => { onIncomplete?.(); return []; }),
      supabase.rpc("hybrid_search_motions", params).then((r) => { if (r.error) onIncomplete?.(); return (r.data || []) as any[]; }, () => { onIncomplete?.(); return []; }),
    ]);
    for (const s of sections) byMeaning.push({ ref: `section:${s.id}`, kind: "report or minutes section", date: null,
      title: `${s.section_title || "Section"}${s.agenda_item_id ? ` (filed under item:${s.agenda_item_id})` : ""}`, preview: String(s.content || "").slice(0, 300) });
    for (const m of motions) byMeaning.push({ ref: `motion:${m.id}`, kind: "motion", date: null, title: `Motion (${m.result || "no result"})`, preview: String(m.text_content || "").slice(0, 300) });
  }
  const line = (h: RecordHit) => `- ${h.ref} [${h.kind}, ${h.date ?? "date unknown"}] ${h.title}: ${h.preview}`;
  const observations = [
    ...searches.map(({ q, hits, coverage }) => `SEARCH "${q}" (${coverage}):\n` + (hits.length ? hits.map(line).join("\n") : "No records matched.")),
    byMeaning.length ? `SEARCH BY MEANING (the question itself):\n${byMeaning.map(line).join("\n")}` : "",
  ].filter(Boolean);
  // What to read: the best hit of each search and the top finds by meaning, sections, motions and bylaws only.
  const readable = (h: RecordHit) => /^(section|motion|bylaw|source):/.test(h.ref);
  const wanted: string[] = [];
  const want = (h: RecordHit | undefined) => { if (h && readable(h) && !wanted.includes(h.ref)) wanted.push(h.ref); };
  for (const h of byMeaning.slice(0, 4)) want(h);
  for (const { hits } of searches) { want(hits.find(readable)); }
  for (const h of byMeaning.slice(4)) want(h);
  const texts = await Promise.all(wanted.slice(0, PREFETCH_READS).map(async (ref) => ({ ref, text: await readRecord(supabase, ref, onIncomplete).catch(() => { onIncomplete?.(); return ""; }) })));
  let used = observations.reduce((n, o) => n + o.length, 0);
  const read: string[] = [];
  for (const { ref, text } of texts) {
    if (!text || used + text.length > PREFETCH_CHARS) continue;
    const record = openSection?.(ref) ?? text;
    observations.push(`READ ${ref}:\n${record}`);
    used += record.length;
    read.push(ref);
  }
  return { log: `Turn 0 (run for you from the question's own words):\n${observations.join("\n\n")}`, used, read };
}

/**
 * Research one question in the City's records: each turn the review model runs any number of searches and reads at
 * once (in parallel), until it can say whether the record supports a statement, and where. `context` is what the
 * caller already knows. Bounded by `maxTurns`, by the size of what it has read (RESEARCH_BUDGET) and, when the caller
 * gives a `deadline` (epoch ms), by the time left: with FINISH_MARGIN_MS to go it gives its finding from what it has
 * read. Never bounded by cutting a record.
 */
export async function research(supabase: SupabaseClient, question: string, context: string, maxTurns = 10, signal?: AbortSignal,
  goal: ResearchGoal = CHECK_STATEMENT, deadline?: number, anchor?:ResearchAnchor): Promise<ResearchFinding> {
  const onIncomplete = anchor?.onIncomplete;
  const log: string[] = [];
  const read = new Set<string>();
  let used = 0;
  // The searches and reads a first turn would ask for are run before it, from the question's own words, so the
  // model's first call can often answer outright (a turn is about 3 s of model time; these are under 2 s of queries).
  const tools = anchor?.matterId ? await createMatterTools(supabase,anchor.matterId) : null;
  let meeting = anchor?.meetingId;
  if(anchor?.entry) context += "\nRendered entry (not evidence): "+anchor.entry;
  if(anchor?.itemId){
    const {data,error}=await supabase.from("agenda_items").select("meeting_id").eq("id",anchor.itemId).maybeSingle();
    if(error) throw error;
    meeting=data?.meeting_id??meeting;
    const entry=await readRecord(supabase,"item:"+anchor.itemId,onIncomplete);
    if(entry.length<=PREFETCH_CHARS){ log.push("ANCHOR item:"+anchor.itemId+"\n"+entry); used+=entry.length; }
  }
  if(meeting && tools){
    const outline=await tools.call("meeting_outline",{meeting:"meeting:"+meeting});
    log.push("MEETING OUTLINE: "+JSON.stringify(outline));
  }
  // Look only after an actual claim has been doubted, never in the independent chronology.
  // Constrain a number search to this case first: a city-wide search for a common tax
  // rate or dollar amount can otherwise bury the right speech under unrelated meetings.
  if (tools && anchor?.meetingIds?.length) {
    const mids = meeting ? [meeting, ...anchor.meetingIds] : anchor.meetingIds;
    const searches = transcriptFigureCalls(question, mids);
    const leads = await Promise.all(searches.map(async ({name, args}) => {
      try {
        const r = await tools.call(name, args);
        if (!("rows" in r) || !r.rows?.length) return "";
        reviewTrace("transcript-leads", { matterId: anchor.matterId, refs: r.rows.map((h: RecordHit) => h.ref) });
        return JSON.stringify(r.rows);
      } catch {
        onIncomplete?.();
        reviewTrace("transcript-leads-unavailable", { matterId: anchor.matterId });
        return "";
      }
    }));
    if (leads.some(Boolean)) {
      const index = "TRANSCRIPT MATCHES IN THIS TOPIC’S MEETINGS. Read those refs first. These are leads, not proof. " +
        "Speaker names are automatic and do not establish identity or role. Speech cannot prove a formal decision.\n" +
        leads.filter(Boolean).join("\n");
      log.push(index);
      used += index.length;
    }
  }
  const pre = await prefetch(supabase, question, context, tools, onIncomplete, anchor?.openSection).catch(() => {
    onIncomplete?.();
    reviewTrace("prefetch-failed", { itemId: anchor?.itemId });
    return null;
  });
  if (pre?.used) { log.push(pre.log); used += pre.used; for (const ref of pre.read) read.add(ref); }
  let rejectedSearch = false, retriedSelection = false;
  for (let turn = 1; turn <= maxTurns + 1; turn++) {
    if(signal?.aborted || (deadline !== undefined && Date.now() >= deadline)) break;
    const last = turn > maxTurns || used > RESEARCH_BUDGET || (deadline !== undefined && Date.now() > deadline - FINISH_MARGIN_MS);
    const prompt = `You research Langford City council's own records to ${goal.task}. Search with specific words (an
address, a bylaw or file number, a name, a figure) and read the records that look relevant in full; run several
searches and reads at once when that helps. A report section belongs to an agenda item (read item:<id> for everything
filed on it, with its motions and video transcript). ${goal.finish}
Only the City's records count: motions, reports, minutes, transcripts of the meeting video, annual reports, and signed
bylaws (bylaw:<id>); a certified dated bylaw outranks minutes, but an undated draft does not establish adoption. For a question about whether a bylaw was read or adopted, search its
number and read the signed bylaw. Sources (source:<id>) are from outside Council's record: a City publication, or a
news report, with the page's text; what one says is evidence only with its attribution ("Victoria News reported…"). Agenda item summaries are model-written notes: they can point you somewhere but
don't count as support. Quote the record's own words exactly in your finding.
${pre?.used ? "Turn 0 was run for you: searches from the question's own words, and the records they found. When they don't answer the question outright, search further yourself.\n" : ""}${last ? "\nYou have used your searches and reads: give your finding now with what you found.\n" : ""}
QUESTION: ${question}
${anchor?.itemId ? "Entry item:"+anchor.itemId+" at meeting:"+meeting : ""}
Call meeting_outline with a meeting:<id> ref to see neighboring agenda items and unattached minutes. Search results are leads, not citations.

WHAT IS ALREADY KNOWN:
${context}

${log.length ? `YOUR RESEARCH SO FAR:\n${log.join("\n\n")}` : "You have not searched yet."}`;
    const data = await nextStep(prompt, signal, deadline === undefined ? 3 : 1, anchor?.labelledPassages);
    reviewTrace("research-turn",{turn,itemId:anchor?.itemId,meetingId:meeting,actions:data.actions.map(a=>({type:a.type,ref:a.ref})),finding:data.finding?{verdict:data.finding.verdict,ref:data.finding.ref}:null});
    if (!last && !retriedSelection && data.finding?.verdict === "supported" && anchor?.labelledPassages &&
        !signal?.aborted && (deadline === undefined || Date.now() < deadline - FINISH_MARGIN_MS)) {
      const why = anchor.selectionError?.(data.finding);
      if (why) {
        // Reject the whole set. Do not infer a neighbouring ID or drop a
        // competing record. The final selection still goes through every gate.
        retriedSelection = true;
        const feedback = `CITATION CHECK: ${why} Re-read the labelled records. Return a complete new set of exact [cite ID] ... [end ID] selectors, including proof of the subject and each claimed step. Never ignore conflicting evidence or guess an ID. Use not_found if proof is missing.`;
        log.push(feedback);
        used += feedback.length;
        continue;
      }
    }
    if (data.finding || !data.actions.length || last) {
      if (!data.finding || rejectedSearch) onIncomplete?.();
      const f = data.finding ?? { verdict: "not_found" as const, quote: null, ref: null, explanation: data.thought };
      return { ...f, steps: turn };
    }
    let invalidSearch = false, validSearch = false;
    const observations = await Promise.all(data.actions.slice(0, deadline===undefined?6:4).map(async (act) => {
      try {
        if (act.type === "search" && act.query) {
          if(tools){
            const result=await tools.call("search",{query:act.query});
            validSearch = true;
            reviewTrace("research-search",{turn,tool:"search",refs:(result as any).rows?.map((r:any)=>r.ref),totals:(result as any).totals,incomplete:(result as any).incomplete});
            return "SEARCH: "+JSON.stringify(result);
          }
          const hits = await searchRecords(supabase, act.query, onIncomplete);
          validSearch = true;
          return `SEARCH "${act.query}":\n` + (hits.length
            ? hits.map((h) => `- ${h.ref} [${h.kind}, ${h.date ?? "date unknown"}] ${h.title}: ${h.preview}`).join("\n")
            : "No records matched. Try other words (fewer, or a number or address).");
        }
        if(act.type==="meeting_outline" && tools && act.ref) return JSON.stringify(await tools.call("meeting_outline",{meeting:act.ref}));
        if (act.type === "read" && act.ref) {
          // A record already in front of the model (read this session, or the entry's own records in the context) is
          // not fetched and sent again: that doubles the prompt for nothing.
          if (read.has(act.ref) || context.includes(`(${act.ref})`)) return `READ ${act.ref}: already above (see ${context.includes(`(${act.ref})`) ? "THE ENTRY'S OWN RECORDS" : "your research so far"}).`;
          read.add(act.ref);
          return `READ ${act.ref}:\n${anchor?.openSection?.(act.ref) ?? await readRecord(supabase, act.ref, onIncomplete)}`;
        }
        return "That action needs a query (search) or a ref (read).";
      } catch (error) {
        if (error instanceof InvalidSearchArguments) invalidSearch = true;
        else onIncomplete?.();
        return `${act.type} failed: ${error instanceof Error ? error.message : String(error)}`;
      }
    }));
    // A rejected query can be harmless if the model corrects it. No database work
    // occurred for that invalid query; actual request failures still count separately.
    if (invalidSearch || validSearch) rejectedSearch = invalidSearch && !validSearch;
    used += observations.reduce((n, o) => n + o.length, 0);
    log.push(`Turn ${turn} (${data.thought}):\n${observations.join("\n\n")}`);
  }
  onIncomplete?.();
  return { verdict: "not_found", quote: null, ref: null, explanation: "Research ended without a finding.", steps: maxTurns };
}
