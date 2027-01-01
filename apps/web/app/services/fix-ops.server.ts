import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { getAiClient } from "./ai/index.server";
import { updateSource } from "./sources.server";
import type { Source } from "../lib/sources";

/**
 * What the fix agents (topic, meeting and property pages) do the same way, in one place. Each agent keeps its own
 * menu, since a page only offers what its records can back, but an action two pages share (correct a source, give a
 * summary writer an instruction, rewrite a topic step's line) is written once here: its fields, its prompt wording,
 * its checks and its writes. A new action that fits more than one page goes here and is added to each menu.
 */

export const squash = (s: string) => s.replace(/\s+/g, " ").trim();
export const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
export const normal = (s: string) => squash(s).toLowerCase().replace(/[“”]/g, "\"").replace(/[‘’]/g, "'");

/** Whether a quote is in the records (whitespace and quote marks aside). Lines a model wrote (NOTES extracted from a
 * report, the agent's own FOUND findings) don't count: a rewrite must rest on the record's words. */
export function quoteInRecords(quote: string | null | undefined, records: string): boolean {
  const q = normal(quote || "");
  const record = normal(records.split("\n").filter((line) => !/^\s*(NOTES \(|FOUND for )/.test(line)).join("\n"));
  if (q.length < 12) return false;
  if (record.includes(q)) return true;
  // Several passages quoted together ("…" "…", or joined with an ellipsis): each must be in the record.
  const pieces = q.split(/"|\s*(?:…|\.\.\.)\s*/).map((x) => x.trim().replace(/^[\s,;]+|[\s,;]+$/g, "")).filter((x) => x.length >= 12);
  return pieces.length > 0 && pieces.every((x) => record.includes(x));
}

// ---------- Correcting a source (topic and property pages show sources) ----------

/** The plan fields of edit_source, spread into an agent's action schema. */
export const EDIT_SOURCE_FIELDS = {
  source_id: z.number().nullable().describe("edit_source: the id after \"source-\" in the source's key. Otherwise null."),
  new_headline: z.string().nullable().describe("edit_source: the source's corrected headline, one plain line that says only what the source says (under 160 characters). null to leave it."),
  new_quote: z.string().nullable().describe("edit_source: a corrected quote, the source text's own words exactly. null to leave it."),
  new_note: z.string().nullable().describe("edit_source: a corrected staff note (shown to staff, not readers), e.g. the figures that differ between reports. null to leave it."),
  new_date_label: z.string().nullable().describe("edit_source: how the date shows when only a season or month is known (\"Spring 2019\"). null to leave it."),
};

/** The menu entry for edit_source, for an agent's prompt. */
export const EDIT_SOURCE_PROMPT = `- edit_source: a SOURCE says less, or something else, than its headline, quote or note claims (an overstated
  headline, a figure the source doesn't give, a date shown wrongly). key is the flag's source-<id>; give source_id and
  only the fields that change (new_headline, new_quote, new_note, new_date_label), and put the source's own words
  that back the change in "source". A headline says what the source says and who said it, never more. If the sources
  disagree (acreage, a total), say so in new_note or drop the figure from the headline.`;

export type SourceStep = { key: string | null; source: string | null; source_id: number | null; new_headline: string | null; new_quote: string | null;
  new_note: string | null; new_date_label: string | null };
export type SourceEditResult = { ok: true; source: Source; edit: Record<string, string> } | { ok: false; why: string };

/** Check an edit_source step and make the change. `flagged` is whether the page's staff-agreed flags (or a page-level
 * note) cover this source; `records` is what the agent read, and `textOf` each source's saved page text, so the quote
 * the change rests on, and any new quote, are checked against the source's own words. */
export async function editSourceOnPage(supabase: SupabaseClient, step: SourceStep,
  ctx: { sources: Source[]; textOf: Map<number, string>; records: string; flagged: (key: string | null) => boolean }): Promise<SourceEditResult> {
  const src = ctx.sources.find((x) => x.id === step.source_id);
  if (!src) return { ok: false, why: "no such source on this page" };
  if (!ctx.flagged(`source-${src.id}`) || (step.key && step.key !== `source-${src.id}` && !ctx.flagged(step.key))) return { ok: false, why: "that source isn't flagged on this page, so nothing changed" };
  const own = [ctx.textOf.get(src.id) || "", src.quote || "", src.headline].join("\n");
  if (!quoteInRecords(step.source, `${ctx.records}\n${own}`)) return { ok: false, why: "its quote isn't the source's exact words, so the source stays; press Fix again" };
  if (step.new_quote && !quoteInRecords(step.new_quote, own)) return { ok: false, why: "the new quote isn't the source's exact words, so the source stays" };
  const edit: Record<string, string> = {
    ...(step.new_headline ? { headline: squash(step.new_headline).slice(0, 200) } : {}),
    ...(step.new_quote ? { quote: step.new_quote } : {}),
    ...(step.new_note ? { note: squash(step.new_note).slice(0, 600) } : {}),
    ...(step.new_date_label ? { date_label: squash(step.new_date_label).slice(0, 40) } : {}),
  };
  if (!Object.keys(edit).length) return { ok: false, why: "the agent didn't give a new headline, quote, note or date" };
  try { await updateSource(supabase, src.id, edit); } catch { return { ok: false, why: "couldn't save the source" }; }
  return { ok: true, source: src, edit };
}

/** The page's sources with each one's saved page text (never shown, read to check quotes). */
export async function loadSources(supabase: SupabaseClient, sources: Source[]): Promise<{ sources: Source[]; textOf: Map<number, string> }> {
  const unique = [...new Map(sources.map((s) => [s.id, s])).values()];
  if (!unique.length) return { sources: unique, textOf: new Map() };
  const { data } = await supabase.from("sources").select("id, content_text").in("id", unique.map((s) => s.id));
  return { sources: unique, textOf: new Map(((data || []) as any[]).map((r) => [r.id as number, (r.content_text || "") as string])) };
}

// ---------- Rewriting a topic's text (summary and "where it stands") ----------

/** One instruction for the summary writer, with the record words it rests on. null when there's nothing to follow. */
export function summaryInstruction(newText: string | null, quote: string | null): string | null {
  const text = squash(newText || "").slice(0, 500);
  if (!text) return null;
  const q = squash(quote || "");
  return `${text}${q ? ` The record says: “${q.slice(0, 250)}”` : ""}`;
}

/** Keep instructions on the topic (matters.meta.editor_notes), so this rewrite and every later one, here or in the
 * pipeline's matter_summaries, follow them. The last ten are kept. */
export async function saveEditorNotes(supabase: SupabaseClient, matterId: number, notes: string[]): Promise<void> {
  if (!notes.length) return;
  const { data: row } = await supabase.from("matters").select("meta").eq("id", matterId).single();
  const meta = (row?.meta || {}) as Record<string, any>;
  await supabase.from("matters").update({ meta: { ...meta, editor_notes: [...new Set<string>([...(meta.editor_notes || []), ...notes])].slice(-10) } }).eq("id", matterId);
}

/** The note's line when a rewrite was set aside because staff edited that text by hand: the person's version stays, so
 * the instruction was not carried out, and the note says how to use the agent's version instead. */
export function heldByHandLine(label: string, fields: ("title" | "summary" | "status_line")[]): string {
  const what = [fields.includes("summary") ? "summary" : "", fields.includes("status_line") ? "\"where it stands\" line" : ""].filter(Boolean).join(" and ");
  return `The ${what} of ${label} wasn't changed: it was edited by hand, so that version was kept. The agent's version is saved as the automatic one; open the pencil and press Reset to automatic to use it.`;
}

/** The note's line for an instruction the rewritten summary doesn't yet follow. */
export function unfollowedLine(u: { note: string; missing?: string }): string {
  return `The summary was rewritten but doesn't yet say what was asked: "${u.note.split(" The record says:")[0].slice(0, 300)}"${u.missing ? ` Still missing: ${u.missing}` : ""}`;
}

// ---------- Did the text do what the editor asked? ----------

const FollowedSchema = z.object({ checks: z.array(z.object({
  followed: z.boolean().describe("Whether the text now does what this instruction asks. A part of the request the records can't support counts as done when the text leaves that part out and states nothing the records don't."),
  missing: z.string().describe("What the instruction asks for that the text still doesn't do, in one short sentence. Empty when followed."),
})) });

/** Judge whether a rewritten text does what each instruction (an editor's request, or a problem staff agreed on) asks.
 * The fact check only asks whether the text is true, so an accurate rewrite that ignores the request passes it:
 * this is the check that catches that. One verdict per instruction, in order. */
export async function checkFollowed(instructions: string[], text: string, records: string, signal?: AbortSignal): Promise<{ instruction: string; followed: boolean; missing: string }[]> {
  if (!instructions.length) return [];
  const { data } = await getAiClient().json({ stage: "review", signal, schema: FollowedSchema, schemaName: "instruction_check",
    prompt: `An editor of a site that follows a city council asked for changes to a page's text. Judge, for each instruction below,
whether the text now does what it asks (its shape and content, not only whether it is true).

Instructions:
${instructions.map((x, i) => `${i + 1}. ${squash(x)}`).join("\n")}

TEXT:
${text}

RECORDS (what the site can state):
${records.slice(0, 30_000)}

Return one check per instruction, in order.` });
  return instructions.map((instruction, i) => ({ instruction, followed: data.checks[i]?.followed ?? false, missing: data.checks[i]?.missing || "" }));
}

// ---------- Rewriting a topic step's or entry's line ----------

export type EntryLine = { line?: string; heading?: string; source?: string };

/** Write entry text onto a topic. `headlines` are item-id -> line for the topic's own steps (timeline_headlines, and
 * staff_headlines, the copy a summary rewrite keeps); `lines` are key -> line/heading for linked mentions, related
 * topics' entries and report entries (entry_lines, which the page shows instead of the generated text). Merges into
 * what's there. Returns an error message, or null. */
export async function writeEntryText(supabase: SupabaseClient, matterId: number, text: { headlines?: Record<string, string>; lines?: Record<string, EntryLine> }): Promise<string | null> {
  const headlines = text.headlines || {}, lines = text.lines || {};
  if (!Object.keys(headlines).length && !Object.keys(lines).length) return null;
  const { data: matter } = await supabase.from("matters").select("meta").eq("id", matterId).single();
  const meta = (matter?.meta || {}) as Record<string, any>;
  const entryLines = { ...(meta.entry_lines || {}) };
  for (const [key, value] of Object.entries(lines)) entryLines[key] = { ...(entryLines[key] || {}), ...value };
  const { error } = await supabase.from("matters").update({ meta: {
    ...meta,
    timeline_headlines: { ...(meta.timeline_headlines || {}), ...headlines },
    staff_headlines: { ...(meta.staff_headlines || {}), ...headlines },
    ...(Object.keys(lines).length ? { entry_lines: entryLines } : {}),
  } }).eq("id", matterId);
  return error ? error.message : null;
}

// ---------- Rewording a decision's plain-language line ----------

/** The plan field of rewrite_decision, spread into an agent's action schema. */
export const REWRITE_DECISION_FIELDS = {
  decision_id: z.number().int().nullable().describe("rewrite_decision: the decision's id (the number after \"decision-\"). fold_amended: the original wording's id. fold_duplicate: the repeat's id. Otherwise null."),
};

/** The menu entry for rewrite_decision, for an agent's prompt. */
export const REWRITE_DECISION_PROMPT = `- rewrite_decision: the "Decision:" line under an entry is wrong (a misspelled street, a wrong figure, a slip the
  minutes made that the rest of the record corrects, or wording that says more than the motion). Give decision_id and
  the new line in new_text: one plain sentence of at most 160 characters saying what Council decided, outcome first.
  Put in "source" the record's own words that back the new line. The motion's own wording (the minutes) is never
  changed: only the plain-language line readers see beside it.`;

export type DecisionLine = { id: number; itemId: number; text: string; summary: string | null };

/** The decisions under the given items, for an agent's prompt ("DECISIONS ON THIS PAGE") and for rewriteDecision. */
export async function decisionLines(supabase: SupabaseClient, itemIds: number[]): Promise<DecisionLine[]> {
  if (!itemIds.length) return [];
  const { data } = await supabase.from("motions").select("id, agenda_item_id, text_content, plain_english_summary").in("agenda_item_id", itemIds).order("id");
  return ((data || []) as any[]).map((m) => ({ id: m.id, itemId: m.agenda_item_id, text: squash(m.text_content || ""), summary: m.plain_english_summary }));
}

/** The prompt block listing the decisions an agent may reword, each under the entry key the page uses for its item. */
export function decisionsBlock(decisions: DecisionLine[], keyOf: (itemId: number) => string | null): string {
  const lines = decisions.map((d) => {
    const key = keyOf(d.itemId);
    return key ? `- decision-${d.id} under [${key}]: "Decision: ${squash(d.summary || "") || "(no plain line; the page shows the motion)"}"\n  motion, in full: ${d.text}` : "";
  }).filter(Boolean);
  return lines.length ? `DECISIONS ON THIS PAGE (rewrite_decision by id):\n${lines.join("\n")}` : "";
}

/** Check a rewrite_decision step and make the change: motions.plain_english_summary, marked as a person's
 * (motions.meta.manual.summary, see pipeline/ingestion/manual_edits.py) so a re-ingest or a motion-summary run keeps
 * it and stores its own as `auto`. Only a decision listed for the page, and only on the record's words. */
export async function rewriteDecision(supabase: SupabaseClient, step: { decision_id: number | null; new_text: string | null; source: string | null },
  ctx: { decisions: DecisionLine[]; records: string; by: string }): Promise<{ ok: true; decision: DecisionLine; text: string } | { ok: false; why: string }> {
  const decision = ctx.decisions.find((d) => d.id === step.decision_id);
  if (!decision) return { ok: false, why: "that decision isn't on this page, so nothing changed" };
  const text = squash(step.new_text || "");
  if (text.length < 15 || text.length > 200) return { ok: false, why: "the new line wasn't usable, so nothing changed" };
  if (!quoteInRecords(step.source, `${ctx.records}\n${decision.text}`)) return { ok: false, why: "its quote isn't the record's exact words, so the decision line stays" };
  const { data: row } = await supabase.from("motions").select("meta, plain_english_summary").eq("id", decision.id).single();
  const meta = (row?.meta || {}) as Record<string, any>;
  const manual = { ...(meta.manual || {}) };
  manual.summary = { by: ctx.by, at: new Date().toISOString(), auto: manual.summary?.auto ?? row?.plain_english_summary ?? null, source: squash(step.source || "").slice(0, 400) };
  const { error } = await supabase.from("motions").update({ plain_english_summary: text, meta: { ...meta, manual } }).eq("id", decision.id);
  if (error) return { ok: false, why: "couldn't save the decision line" };
  decision.summary = text;
  return { ok: true, decision, text };
}

// ---------- Taking a wrong address off a topic ----------

/** The plan field of unlink_address, spread into an agent's action schema. */
export const UNLINK_ADDRESS_FIELDS = {
  property_id: z.number().int().nullable().describe("unlink_address: the address's id (the number after \"address-\"). Otherwise null."),
};

/** The menu entry for unlink_address, for an agent's prompt. */
export const UNLINK_ADDRESS_PROMPT = `- unlink_address: an address mapped to this topic (listed under ADDRESSES MAPPED TO THIS TOPIC) isn't where it
  happens: a misspelled street the rest of the record corrects ("Atkins Rd" for "Atkins Avenue"), a neighbouring lot
  named only in passing, or a place the topic is not about. Give property_id and in "source" the record's words that
  show the right address. The address stays on the site; it just stops being linked to this topic (and the map pin
  and "at this address" link go). Never unlink the only address the records support.`;

export type MappedAddress = AddressRef & { itemIds: number[] };

/** The addresses a topic is linked to (its own link and its items'), as its page maps them. */
export async function mappedAddresses(supabase: SupabaseClient, matterId: number): Promise<MappedAddress[]> {
  const { data } = await supabase.from("property_links").select("property_id, agenda_item_id, properties!inner(address, slug, civic_number, hidden)")
    .eq("matter_id", matterId).eq("hidden", false).eq("properties.hidden", false);
  const out = new Map<number, MappedAddress>();
  for (const r of (data || []) as any[]) {
    const p = Array.isArray(r.properties) ? r.properties[0] : r.properties;
    const a = out.get(r.property_id) ?? { id: r.property_id, address: p?.address || "", slug: p?.slug || "", civic_number: p?.civic_number || "", itemIds: [] as number[] };
    if (r.agenda_item_id && !a.itemIds.includes(r.agenda_item_id)) a.itemIds.push(r.agenda_item_id);
    out.set(r.property_id, a);
  }
  return [...out.values()];
}

/** The prompt block listing a topic's addresses. */
export function addressesBlock(addresses: MappedAddress[]): string {
  return addresses.length ? `ADDRESSES MAPPED TO THIS TOPIC (unlink_address or merge_address by id):\n${addresses.map((a) =>
    `- address-${a.id}: ${a.address}${a.itemIds.length ? ` (from item${a.itemIds.length === 1 ? "" : "s"} ${a.itemIds.join(", ")})` : ""}`).join("\n")}` : "";
}

/** Check an unlink_address step and hide that address's links to the topic (property_links.hidden, which the
 * pipeline's properties stage keeps). It refuses to take off the topic's last address. */
export async function unlinkAddress(supabase: SupabaseClient, matterId: number, step: { property_id: number | null; source: string | null },
  ctx: { addresses: MappedAddress[]; records: string }): Promise<{ ok: true; address: MappedAddress } | { ok: false; why: string }> {
  const address = ctx.addresses.find((a) => a.id === step.property_id);
  if (!address) return { ok: false, why: "that address isn't mapped to this topic, so nothing changed" };
  if (ctx.addresses.length < 2) return { ok: false, why: "it's the topic's only address, so it stays" };
  if (!quoteInRecords(step.source, ctx.records)) return { ok: false, why: "its quote isn't the record's exact words, so the address stays" };
  const { error } = await supabase.from("property_links").update({ hidden: true }).eq("property_id", address.id).eq("matter_id", matterId);
  if (error) return { ok: false, why: "couldn't unlink the address" };
  ctx.addresses.splice(ctx.addresses.indexOf(address), 1);
  return { ok: true, address };
}

// ---------- Merging two spellings of one address ----------

/** The plan field of merge_address (with UNLINK_ADDRESS_FIELDS' property_id, the address that goes away). */
export const MERGE_ADDRESS_FIELDS = {
  into_property_id: z.number().int().nullable().describe("merge_address: the id of the address that stays (property_id is the one merged into it). Otherwise null."),
};

/** The menu entry for merge_address, for an agent's prompt. */
export const MERGE_ADDRESS_PROMPT = `- merge_address: two listed addresses are one lot spelled two ways (the same civic number on "Atkins Rd" and
  "Atkins Avenue", where the rest of the record names it one way). Give property_id, the wrong spelling, and
  into_property_id, the one that stays, and in "source" the record's words that give the right one. Everything linked
  to the wrong spelling moves to the right one and its page redirects there; later meetings that use the wrong
  spelling link to the right one too. Prefer this to unlink_address whenever the address is another spelling of one
  that is listed. Never merge two different lots (different civic numbers) or a street.`;

export type AddressRef = { id: number; address: string; slug: string; civic_number: string };

/** What a merge changed, kept on the alias row (properties.meta.merged.journal) so it can be undone exactly. */
export type AddressMergeJournal = {
  moved_links: number[];
  dropped_links: { agenda_item_id: number | null; matter_id: number | null; source: string | null; hidden: boolean }[];
  moved_sources: number[];
  dropped_sources: { source_id: number; hidden: boolean }[];
  repointed_aliases: number[];
  was_hidden: boolean;
};

/** Merge one address into another: its links (topics, items) and sources move to `into` (a link `into` already has
 * is dropped, keeping `into`'s), and it becomes a hidden alias (properties.meta.merged_into) whose page redirects.
 * The properties stage maps its spelling onto `into` from then on. Both must be lots with the same civic number.
 * Every row it moves or drops is written to the alias's journal in the same update that marks it merged. */
export async function mergeAddress(supabase: SupabaseClient, from: AddressRef, into: AddressRef, by: string): Promise<string | null> {
  if (from.id === into.id) return "they are the same address";
  if (!from.civic_number || from.civic_number !== into.civic_number) return "they aren't the same civic number, so they're different lots";
  const [{ data: fromLinks }, { data: intoLinks }, { data: row }] = await Promise.all([
    supabase.from("property_links").select("id, agenda_item_id, matter_id, source, hidden").eq("property_id", from.id),
    supabase.from("property_links").select("agenda_item_id, matter_id").eq("property_id", into.id),
    supabase.from("properties").select("meta, hidden").eq("id", from.id).single(),
  ]);
  if ((row?.meta as any)?.merged_into) return "that address was already merged";
  const has = new Set(((intoLinks || []) as any[]).map((l) => (l.agenda_item_id ? `i${l.agenda_item_id}` : `m${l.matter_id}`)));
  const move: number[] = [], drop: number[] = [];
  for (const l of (fromLinks || []) as any[]) (has.has(l.agenda_item_id ? `i${l.agenda_item_id}` : `m${l.matter_id}`) ? drop : move).push(l.id);
  if (move.length) {
    const { error } = await supabase.from("property_links").update({ property_id: into.id }).in("id", move);
    if (error) return "couldn't move its links";
  }
  if (drop.length) await supabase.from("property_links").delete().in("id", drop);
  // Sources: moved unless `into` already has the same one.
  const [{ data: fromSources }, { data: intoSources }] = await Promise.all([
    supabase.from("source_links").select("id, source_id, hidden").eq("property_id", from.id),
    supabase.from("source_links").select("source_id").eq("property_id", into.id),
  ]);
  const hasSource = new Set(((intoSources || []) as any[]).map((s) => s.source_id));
  const sourceMove = ((fromSources || []) as any[]).filter((s) => !hasSource.has(s.source_id)).map((s) => s.id);
  const sourceDrop = ((fromSources || []) as any[]).filter((s) => hasSource.has(s.source_id)).map((s) => s.id);
  if (sourceMove.length) await supabase.from("source_links").update({ property_id: into.id }).in("id", sourceMove);
  if (sourceDrop.length) await supabase.from("source_links").delete().in("id", sourceDrop);
  // Addresses merged into this one earlier now point at `into` directly.
  const { data: earlier } = await supabase.from("properties").select("id, meta").contains("meta", { merged_into: from.id });
  for (const e of (earlier || []) as any[]) await supabase.from("properties").update({ meta: { ...e.meta, merged_into: into.id } }).eq("id", e.id);
  const journal: AddressMergeJournal = {
    moved_links: move,
    dropped_links: ((fromLinks || []) as any[]).filter((l) => drop.includes(l.id))
      .map((l) => ({ agenda_item_id: l.agenda_item_id ?? null, matter_id: l.matter_id ?? null, source: l.source ?? null, hidden: !!l.hidden })),
    moved_sources: sourceMove,
    dropped_sources: ((fromSources || []) as any[]).filter((s) => sourceDrop.includes(s.id)).map((s) => ({ source_id: s.source_id, hidden: !!s.hidden })),
    repointed_aliases: ((earlier || []) as any[]).map((e) => e.id),
    was_hidden: !!(row as any)?.hidden,
  };
  const { error } = await supabase.from("properties").update({ hidden: true,
    meta: { ...((row?.meta || {}) as Record<string, any>), merged_into: into.id, merged: { by, at: new Date().toISOString(), from_address: from.address, journal } } }).eq("id", from.id);
  return error ? "couldn't mark it merged" : null;
}

/** Undo a journalled merge: the links and sources it moved go back (only those still where the merge put them),
 * the ones it dropped are recreated, addresses it re-pointed point at this one again, and the row is a listed
 * address once more. A merge made before journals existed has nothing to replay and is refused. Links the
 * properties stage added to `into` for this spelling after the merge move back on its next run. */
export async function unmergeAddress(supabase: SupabaseClient, fromId: number, by: string): Promise<string | null> {
  const { data: row } = await supabase.from("properties").select("meta").eq("id", fromId).single();
  const meta = { ...((row?.meta || {}) as Record<string, any>) };
  const into = meta.merged_into as number | undefined;
  if (!into) return "that address isn't merged into another";
  const journal = meta.merged?.journal as AddressMergeJournal | undefined;
  if (!journal) return "that merge was made before merges were journalled, so it can't be undone automatically";
  if (journal.moved_links.length) {
    const { data: still } = await supabase.from("property_links").select("id").in("id", journal.moved_links).eq("property_id", into);
    const ids = ((still || []) as any[]).map((l) => l.id);
    if (ids.length) {
      const { error } = await supabase.from("property_links").update({ property_id: fromId }).in("id", ids);
      if (error) return "couldn't move its links back";
    }
  }
  if (journal.dropped_links.length) {
    const { error } = await supabase.from("property_links").insert(journal.dropped_links.map((l) => ({ ...l, property_id: fromId, source: l.source ?? "admin" })));
    if (error) return "couldn't restore its links";
  }
  if (journal.moved_sources.length) {
    const { data: still } = await supabase.from("source_links").select("id").in("id", journal.moved_sources).eq("property_id", into);
    const ids = ((still || []) as any[]).map((l) => l.id);
    if (ids.length) await supabase.from("source_links").update({ property_id: fromId }).in("id", ids);
  }
  if (journal.dropped_sources.length) await supabase.from("source_links").insert(journal.dropped_sources.map((s) => ({ ...s, property_id: fromId })));
  if (journal.repointed_aliases.length) {
    const { data: aliases } = await supabase.from("properties").select("id, meta").in("id", journal.repointed_aliases);
    for (const a of (aliases || []) as any[]) {
      if (a.meta?.merged_into === into) await supabase.from("properties").update({ meta: { ...a.meta, merged_into: fromId } }).eq("id", a.id);
    }
  }
  const { merged_into: _into, merged, ...rest } = meta;
  const { error } = await supabase.from("properties").update({ hidden: journal.was_hidden,
    meta: { ...rest, unmerged: { by, at: new Date().toISOString(), from: into, merge: { by: merged?.by, at: merged?.at } } } }).eq("id", fromId);
  return error ? "couldn't restore the address" : null;
}

/** The menu entry for unmerge_address, for an agent's prompt. */
export const UNMERGE_ADDRESS_PROMPT = `- unmerge_address: staff say a spelling merged into this address is a different lot after all and ask for the merge
  to be undone. Give property_id, the merged spelling as listed under SPELLINGS MERGED INTO THIS ADDRESS. The links
  and sources the merge moved go back to it and it is its own page again. Only when staff ask for it in so many
  words; never to tidy up, and never for a spelling marked as not undoable.`;

/** The spellings merged into an address, for the planner: each with whether its merge kept a journal to undo from. */
export async function mergedSpellings(supabase: SupabaseClient, propertyId: number): Promise<{ list: { id: number; address: string; undoable: boolean }[]; text: string }> {
  const { data } = await supabase.from("properties").select("id, address, meta").contains("meta", { merged_into: propertyId }).limit(20);
  const list = ((data || []) as any[]).map((p) => ({ id: p.id as number, address: String(p.address), undoable: !!p.meta?.merged?.journal,
    at: String(p.meta?.merged?.at || "").slice(0, 10) }));
  return { list, text: list.length ? `SPELLINGS MERGED INTO THIS ADDRESS (unmerge_address by id):\n${list.map((p) =>
    `- address-${p.id}: ${p.address}${p.at ? ` (merged ${p.at})` : ""}${p.undoable ? "" : " (not undoable: merged before merges kept a journal)"}`).join("\n")}` : "" };
}

// ---------- Folding a motion into its amended version ----------

/** The plan field of fold_amended (with REWRITE_DECISION_FIELDS' decision_id, the original motion). */
export const FOLD_AMENDED_FIELDS = {
  amended_decision_id: z.number().int().nullable().describe("fold_amended: the id of the decision that is the motion as amended (decision_id is the original wording it replaced). fold_duplicate: the id of the copy that stays (decision_id is the repeat). Otherwise null."),
};

/** The menu entry for fold_amended, for an agent's prompt. */
export const FOLD_AMENDED_PROMPT = `- fold_amended: one entry shows the same decision twice because the minutes record a motion, an amendment to it,
  and then "the main motion as amended": the original wording isn't a separate decision. Give decision_id, the
  original wording, and amended_decision_id, the motion as amended (both under the same entry, in DECISIONS ON THIS
  PAGE), and in "source" the minutes' words that show the amendment (e.g. "On the Main Motion as Amended"). The
  original stays in the record and on the meeting page; the topic's timeline shows only the amended decision.`;

/** Mark a motion as replaced by its amended version (motions.meta.amended_by), which the topic timeline folds away.
 * Both must be listed for the page, under the same item, and the minutes' words must show the amendment. */
export async function foldAmended(supabase: SupabaseClient, step: { decision_id: number | null; amended_decision_id: number | null; source: string | null },
  ctx: { decisions: DecisionLine[]; records: string; by: string }): Promise<{ ok: true; original: DecisionLine; amended: DecisionLine } | { ok: false; why: string }> {
  const original = ctx.decisions.find((d) => d.id === step.decision_id), amended = ctx.decisions.find((d) => d.id === step.amended_decision_id);
  if (!original || !amended || original.id === amended.id) return { ok: false, why: "both decisions must be on this page" };
  if (original.itemId !== amended.itemId) return { ok: false, why: "the two decisions are under different entries" };
  if (!/amend/i.test(step.source || "") || !quoteInRecords(step.source, ctx.records)) return { ok: false, why: "its quote isn't the minutes' words showing the amendment" };
  const { data: row } = await supabase.from("motions").select("meta").eq("id", original.id).single();
  const meta = (row?.meta || {}) as Record<string, any>;
  const { error } = await supabase.from("motions").update({ meta: { ...meta, amended_by: amended.id,
    amended_note: { by: ctx.by, at: new Date().toISOString(), source: squash(step.source || "").slice(0, 400) } } }).eq("id", original.id);
  return error ? { ok: false, why: "couldn't save it" } : { ok: true, original, amended };
}

/** The menu entry for fold_duplicate, for an agent's prompt. */
export const FOLD_DUPLICATE_PROMPT = `- fold_duplicate: the same motion is stored twice under one entry (the same words and the same outcome, listed twice
  in DECISIONS ON THIS PAGE). Give decision_id, the repeat, and amended_decision_id, the copy that stays (the one
  with the mover, seconder or votes when only one has them). It is checked word for word; the repeat stays in the
  record and the page shows the decision once. When the wording differs because of an amendment, use fold_amended.`;

const sameWords = (a: string, b: string) => a.toLowerCase().replace(/\W+/g, "") === b.toLowerCase().replace(/\W+/g, "");

/** Mark a motion as a repeat of another under the same item (motions.meta.duplicate_of): the same words and outcome. */
export async function foldDuplicate(supabase: SupabaseClient, step: { decision_id: number | null; amended_decision_id: number | null },
  ctx: { decisions: DecisionLine[]; by: string }): Promise<{ ok: true; repeat: DecisionLine; kept: DecisionLine } | { ok: false; why: string }> {
  const repeat = ctx.decisions.find((d) => d.id === step.decision_id), kept = ctx.decisions.find((d) => d.id === step.amended_decision_id);
  if (!repeat || !kept || repeat.id === kept.id) return { ok: false, why: "both decisions must be on this page" };
  if (repeat.itemId !== kept.itemId) return { ok: false, why: "the two decisions are under different entries" };
  const { data: rows } = await supabase.from("motions").select("id, text_content, result, meta").in("id", [repeat.id, kept.id]);
  const a = ((rows || []) as any[]).find((r) => r.id === repeat.id), b = ((rows || []) as any[]).find((r) => r.id === kept.id);
  if (!a || !b) return { ok: false, why: "a decision couldn't be read" };
  if (!sameWords(a.text_content || "", b.text_content || "") || (a.result || "") !== (b.result || "")) return { ok: false, why: "their words or outcomes differ, so they aren't the same motion" };
  if ((b.meta as any)?.duplicate_of === repeat.id || (b.meta as any)?.amended_by === repeat.id) return { ok: false, why: "the copy that stays is already folded into the other" };
  const { error } = await supabase.from("motions").update({ meta: { ...((a.meta || {}) as Record<string, any>), duplicate_of: kept.id,
    duplicate_note: { by: ctx.by, at: new Date().toISOString() } } }).eq("id", repeat.id);
  return error ? { ok: false, why: "couldn't save it" } : { ok: true, repeat, kept };
}
