import type { SupabaseClient } from "@supabase/supabase-js";
import type { PageFlag } from "../lib/page-review-types";
import { mentionLabel } from "../lib/timeline-story";
import { normalizeCitation } from "./citation-gate.server";
import { decisionBlocks, instruments } from "./record-decisions.server";

/**
 * Staff fixes to a topic page's timeline from the page review bar: remove an entry that doesn't belong, ask the
 * pipeline to search again for what's missing (a find_matter_links job), and accept or reject what it suggests.
 * Every decision is kept on the link (review, reviewed_by, reviewed_at): the pipeline never re-adds, re-checks or
 * deletes a decided link, and shows its next judgments the latest decisions as examples.
 */

export type Suggestion = {
  table: "matter_links" | "matter_report_mentions" | "property_items" | "property_matters";
  id: number;
  kind: "mention" | "related" | "report";
  date: string | null;
  title: string;
  quote: string | null;
  /** For a meeting item: the topic it is already a step of, when that is another topic (so the editor sees it is
   * not a missing step of this one but a mention of a different story). */
  topic?: { id: number; slug: string; title: string } | null;
  href: string | null;
  /** The reviewer model's reason, and where the topic's name was found. */
  reason: string | null;
  /** The Decisions API's probability that it belongs (items only), for sorting and later comparison. */
  score: number | null;
  foundIn: "item" | "document" | "spoken" | "report" | "topic" | "similar" | null;
  /** Staff said yes (👍): accepted but still hidden, to be added by the fix agent on the next Fix. */
  agreed: boolean;
  /** For a meeting item: its agenda item id (its entry will be "mention-<id>"). */
  itemId: number | null;
};
export type FindJob = { id: string; status: string; requested_at: string; finished_at: string | null; suggested: number | null };

/** The topic a /matters/<slug> path shows (its canonical matter), or null for any other page. */
export async function matterForPath(supabase: SupabaseClient, path: string): Promise<number | null> {
  const slug = path.match(/^\/matters\/([^/]+)$/)?.[1];
  if (!slug) return null;
  const { data } = await supabase.from("matters").select("id, merged_into").eq("slug", slug).maybeSingle();
  if (!data) return null;
  return data.merged_into ?? data.id;
}

const decided = (userId: string, review: "removed" | "accepted" | "rejected") => ({
  review, reviewed_by: userId, reviewed_at: new Date().toISOString(),
});

/** Which timeline entries can be removed here: links found for this topic. An item filed under the topic itself
 * is moved in the pipeline's matter tools, not here. */
export function removableKey(key: string | null | undefined) {
  return !!key && /^(mention|background|report|evidence)-\d+$/.test(key);
}

/** Remove one timeline entry from a topic page. Returns what was removed, in words, for the bar. */
/** An item that is only a section heading of its agenda ("5. PRESENTATIONS"): a bare number for its order. */
export const isHeadingOrder = (order: string | null | undefined) => /^\d+\.?$/.test((order || "").trim());

/** The items under a section heading at its meeting (5. → 5.1, 5.2…), for re-pointing a mention of the heading. */
export async function headingChildren(supabase: SupabaseClient, itemId: number): Promise<{ id: number; item_order: string; title: string; matter_id: number | null }[]> {
  const { data: heading } = await supabase.from("agenda_items").select("meeting_id, item_order").eq("id", itemId).maybeSingle();
  if (!heading?.meeting_id || !isHeadingOrder(heading.item_order)) return [];
  const prefix = `${String(heading.item_order).trim().replace(/\.$/, "")}.`;
  const { data } = await supabase.from("agenda_items").select("id, item_order, title, matter_id").eq("meeting_id", heading.meeting_id).like("item_order", `${prefix}%`).order("id");
  return ((data || []) as any[]).filter((i) => i.id !== itemId && String(i.item_order).length > prefix.length)
    .map((i) => ({ id: i.id, item_order: i.item_order, title: String(i.title || "").split("\n")[0], matter_id: i.matter_id }));
}

/** A mention that links a section heading ("5. PRESENTATIONS") is re-pointed at the item under it that is about this
 * topic. If the topic already shows that item (filed here, or mentioned), the heading's mention just comes off. */
export async function repointMention(supabase: SupabaseClient, matterId: number, headingId: number, toItemId: number, userId: string): Promise<string> {
  const children = await headingChildren(supabase, headingId);
  const target = children.find((c) => c.id === toItemId);
  if (!target) throw new Error("that item isn't under the heading at the same meeting");
  const { data: existing } = await supabase.from("matter_links").select("id").eq("matter_id", matterId).eq("agenda_item_id", toItemId).eq("kind", "mention").eq("hidden", false);
  if (target.matter_id === matterId || existing?.length) {
    await removeEntry(supabase, matterId, `mention-${headingId}`, userId);
    return `This topic already shows ${target.item_order} ${target.title}, so the heading's entry came off.`;
  }
  const { data, error } = await supabase.from("matter_links").update({ agenda_item_id: toItemId, ...decided(userId, "accepted") })
    .eq("matter_id", matterId).eq("agenda_item_id", headingId).eq("kind", "mention").select("id");
  if (error || !data?.length) throw new Error("the entry couldn't be re-pointed");
  return `The entry now links ${target.item_order} ${target.title}.`;
}

export async function removeEntry(supabase: SupabaseClient, matterId: number, key: string, userId: string): Promise<string> {
  const [, kind, raw] = key.match(/^(mention|background|report|evidence)-(\d+)$/) || [];
  const id = Number(raw);
  if (!kind || !Number.isSafeInteger(id)) throw new Error("That entry can't be removed here.");

  if (kind === "evidence") {
    // A supporting record (a page of a report or budget that names this topic).
    const { data, error } = await supabase.from("matter_evidence").update({ hidden: true, ...decided(userId, "removed") })
      .eq("id", id).eq("matter_id", matterId).select("id");
    if (error || !data?.length) throw new Error("Could not remove that entry.");
    return "Removed the supporting record from this page.";
  }

  if (kind === "mention") {
    const { data, error } = await supabase.from("matter_links").update({ hidden: true, ...decided(userId, "removed") })
      .eq("matter_id", matterId).eq("agenda_item_id", id).eq("kind", "mention").select("id");
    if (error || !data?.length) throw new Error("Could not remove that entry.");
    return "Removed the entry from this page.";
  }
  if (kind === "report") {
    const { data, error } = await supabase.from("matter_report_mentions").update({ hidden: true, ...decided(userId, "removed") })
      .eq("matter_id", matterId).eq("id", id).select("id");
    if (error || !data?.length) throw new Error("Could not remove that entry.");
    return "Removed the annual report page from this topic.";
  }
  // A background entry is borrowed from a related topic: only this entry comes off this page (meta.hidden_background).
  // The related topic stays linked, with its other entries, and keeps this item on its own page.
  const owner = await relatedOwner(supabase, matterId, id);
  // Every background entry comes through a related topic; one that can't be traced is a bug to find, not to mask.
  if (!owner) throw new Error("Could not trace which related topic brings that entry here, so it wasn't removed.");
  const { data: topic, error: readError } = await supabase.from("matters").select("meta").eq("id", matterId).single();
  if (readError || !topic) throw new Error("Could not remove that entry.");
  const meta = (topic.meta || {}) as Record<string, any>;
  const hidden = { ...(meta.hidden_background || {}), [String(id)]: { by: userId, at: new Date().toISOString(), via: owner } };
  const { error } = await supabase.from("matters").update({ meta: { ...meta, hidden_background: hidden } }).eq("id", matterId);
  if (error) throw new Error("Could not remove that entry.");
  return "Took the entry off this page. Its own topic still has it, and the related topic stays linked.";
}

async function relatedOwner(supabase: SupabaseClient, matterId: number, itemId: number): Promise<number | null> {
  const { data: links } = await supabase.from("matter_links").select("matter_id, related_matter_id")
    .eq("kind", "related_matter").eq("hidden", false).or(`matter_id.eq.${matterId},related_matter_id.eq.${matterId}`);
  const related = new Set((links || []).map((l) => (l.matter_id === matterId ? l.related_matter_id : l.matter_id)));
  const { data: item } = await supabase.from("agenda_items").select("matter_id").eq("id", itemId).maybeSingle();
  if (item?.matter_id && related.has(item.matter_id)) return item.matter_id;
  const { data: mentions } = await supabase.from("matter_links").select("matter_id")
    .eq("kind", "mention").eq("agenda_item_id", itemId).eq("hidden", false);
  return (mentions || []).map((m) => m.matter_id).find((id) => related.has(id)) ?? null;
}

/** Priority of a job a person is waiting on. The worker claims the highest priority first (claim_next_pipeline_job orders
 * by priority DESC, then requested_at), so these jump batches queued in bulk, which stay at the default 0. */
export const INTERACTIVE_JOB_PRIORITY = 10;

/** Ask the pipeline to search again for this topic; suggestions arrive when the worker has run it. A person is waiting, so
 * it jumps the queue; pass `priority: 0` for a bulk request. */
export async function requestFindMissing(supabase: SupabaseClient, matterId: number, userId: string | null, priority = INTERACTIVE_JOB_PRIORITY, localOnly = false) {
  const { data: municipality } = await supabase.from("municipalities").select("id").order("id").limit(1).maybeSingle();
  const { error } = await supabase.from("pipeline_jobs").insert({
    municipality_id: municipality?.id ?? 1, job_type: "find_matter_links", args: { matter_id: matterId, ...(localOnly ? { local_only: true } : {}) },
    requested_by: userId, max_attempts: 1, priority,
  });
  if (error) throw new Error("Could not start the search.");
}

export async function latestFindJob(supabase: SupabaseClient, matterId: number): Promise<FindJob | null> {
  const { data } = await supabase.from("pipeline_jobs").select("id, status, requested_at, finished_at, result")
    .eq("job_type", "find_matter_links").eq("args->>matter_id", String(matterId))
    .order("requested_at", { ascending: false }).limit(1).maybeSingle();
  if (!data) return null;
  const suggested = Number((data.result as Record<string, unknown> | null)?.suggested);
  return { id: String(data.id), status: data.status, requested_at: data.requested_at, finished_at: data.finished_at,
    suggested: Number.isFinite(suggested) ? suggested : null };
}

/** Suggestions waiting for a decision on this topic. */
export async function listSuggestions(supabase: SupabaseClient, matterId: number): Promise<Suggestion[]> {
  const [mentions, related, pages] = await Promise.all([
    supabase.from("matter_links").select("id, agenda_item_id, review, quote, confidence, suggest_reason, found_in, agenda_items(title, matter_id, matters(id, slug, title, meta), meetings(slug, meeting_date))")
      .eq("matter_id", matterId).eq("kind", "mention").not("suggested_at", "is", null).eq("hidden", true).or("review.is.null,review.eq.accepted").limit(50),
    supabase.from("matter_links").select("id, matter_id, related_matter_id, suggest_reason, review")
      .eq("kind", "related_matter").not("suggested_at", "is", null).eq("hidden", true).or("review.is.null,review.eq.accepted")
      .or(`matter_id.eq.${matterId},related_matter_id.eq.${matterId}`).limit(20),
    supabase.from("matter_report_mentions").select("id, page, quote, suggest_reason, review, public_reports(year, title)")
      .eq("matter_id", matterId).not("suggested_at", "is", null).eq("hidden", true).or("review.is.null,review.eq.accepted").limit(20),
  ]);
  const otherIds = (related.data || []).map((l) => (l.matter_id === matterId ? l.related_matter_id : l.matter_id));
  const { data: others } = otherIds.length
    ? await supabase.from("matters").select("id, slug, title, meta, first_seen").in("id", otherIds)
    : { data: [] as any[] };
  const one = <T,>(value: T | T[] | null | undefined) => (Array.isArray(value) ? value[0] : value) ?? null;
  return [
    ...(mentions.data || []).map((l: any) => {
      const item = one(l.agenda_items) as any;
      const meeting = one(item?.meetings) as any;
      const owner = one(item?.matters) as any;
      return { table: "matter_links" as const, id: l.id, kind: "mention" as const, date: meeting?.meeting_date ?? null,
        title: item?.title?.split("\n")[0] || "Agenda item", quote: l.quote, href: meeting?.slug ? `/meetings/${meeting.slug}` : null,
        reason: l.suggest_reason ?? null, score: l.confidence ?? null, foundIn: l.found_in ?? null,
        agreed: l.review === "accepted", itemId: l.agenda_item_id ?? null,
        topic: owner && owner.id !== matterId && !owner.meta?.hidden ? { id: owner.id, slug: owner.slug, title: owner.meta?.display_title || owner.title } : null };
    }),
    ...(related.data || []).map((l: any) => {
      const other = (others || []).find((m: any) => m.id === (l.matter_id === matterId ? l.related_matter_id : l.matter_id));
      return { table: "matter_links" as const, id: l.id, kind: "related" as const, date: other?.first_seen ?? null,
        title: other?.meta?.display_title || other?.title || "A related topic", quote: null, href: other?.slug ? `/matters/${other.slug}` : null,
        reason: l.suggest_reason ?? null, score: null, foundIn: "topic" as const, agreed: l.review === "accepted", itemId: null };
    }),
    ...(pages.data || []).map((p: any) => {
      const report = one(p.public_reports) as any;
      return { table: "matter_report_mentions" as const, id: p.id, kind: "report" as const, date: report ? `${report.year}-12-31` : null,
        title: `${report?.year ?? ""} annual report, page ${p.page}`.trim(), quote: p.quote, href: null,
        reason: p.suggest_reason ?? null, score: null, foundIn: "report" as const, agreed: p.review === "accepted", itemId: null };
    }),
  ].sort((a, b) => (b.score ?? 0.5) - (a.score ?? 0.5) || String(b.date).localeCompare(String(a.date)));
}

/** Staff's 👍 on a suggestion (or taking it back): marked accepted but left hidden; the fix agent publishes it on the
 * next Fix, with the page's other fixes and one summary rewrite. */
export async function agreeSuggestion(supabase: SupabaseClient, matterId: number, table: Suggestion["table"], id: number,
  agree: boolean, userId: string) {
  let query = supabase.from(table).update(agree ? decided(userId, "accepted") : { review: null, reviewed_by: null, reviewed_at: null })
    .eq("id", id).eq("hidden", true).not("suggested_at", "is", null);
  query = table === "matter_report_mentions" ? query.eq("matter_id", matterId)
    : query.or(`matter_id.eq.${matterId},related_matter_id.eq.${matterId}`);
  const { data, error } = await query.select("id");
  if (error || !data?.length) throw new Error("Could not save that.");
}

/** Accept (publish) or reject (keep hidden for good) one suggestion on this topic. */
export async function decideSuggestion(supabase: SupabaseClient, matterId: number, table: Suggestion["table"], id: number,
  accept: boolean, userId: string) {
  let query = supabase.from(table).update({ hidden: !accept, ...decided(userId, accept ? "accepted" : "rejected") })
    .eq("id", id).not("suggested_at", "is", null);
  query = table === "matter_report_mentions" ? query.eq("matter_id", matterId)
    : query.or(`matter_id.eq.${matterId},related_matter_id.eq.${matterId}`);
  const { data, error } = await query.select("id");
  if (error || !data?.length) throw new Error("Could not save that decision.");
}

/** The timeline entry an agreed "missing decision" finding adds: what the editor is shown, and what Fix writes. */
export type CitedStep = NonNullable<PageFlag["step"]>;

/** The places `words` stand in `text` as whole words: "Bylaw No. 201" is not found in "Bylaw No. 2011". */
function wholeSpans(text: string, words: string): [number, number][] {
  const found: [number, number][] = [];
  for (let at = text.indexOf(words); at >= 0; at = text.indexOf(words, at + 1))
    if (!/[a-z0-9]/.test(text[at - 1] ?? " ") && !/[a-z0-9]/.test(text[at + words.length] ?? " ")) found.push([at, at + words.length]);
  return found;
}

/** Lower case, single spaces, one kind of dash, no closing punctuation: a heading the minutes print, beside an item's title. */
const foldedTitle = (text: string) => normalizeCitation(text).replace(/[\u2010-\u2015\u2212]/g, "-").replace(/\s*-\s*/g, " - ").replace(/[\s.:;,]+$/, "");
/** A line of minutes without the list marker in front of a heading: "a)", "(b)", "8.", "10.3". */
const unmarked = (line: string) => line.replace(/^\s*(?:\(?[a-z]\)|\(?\d{1,3}\)|\d{1,3}(?:\.\d{1,3})*\.?)\s+/i, "");

/**
 * The agenda item a cited decision is recorded under, proven from the quoted words, or an error (in words for the
 * editor) when the records do not single one out. Nothing is guessed and nothing is written.
 *
 * Where a record is filed is not proof: minutes are often one section for a whole heading ("10. BYLAWS") that is filed
 * under no item, or under one of several, and holds the adjacent votes of each. So the item is the one whose motion,
 * as the meeting's motions record it, stands in the cited record where the quote is: the quote holds that motion
 * through to its end, or lies inside it. A quote over the motions of several items is this topic's only when exactly one of them names a bylaw
 * or file of this topic's own (read by the record rules, as everywhere else). A quote that touches no motion leaves
 * only the filing, which stands when nothing speaks against it: no other item's motion is in that record, and the
 * quote names no bylaw or file that the item's own title and motions lack. Otherwise it is left for a person.
 *
 * Not every vote has a motion row. When none of the meeting's rows holds the quoted words, the minutes can still say
 * whose decision it is: the quote holds one motion the minutes print (from its operative words to its result), and
 * the words from the vote before it down to that motion, or the motion itself, name exactly one of the meeting's
 * agenda items. An item is named by its title standing as a heading line, or by a bylaw or file number that its title
 * alone among the meeting's items carries. Two items named, or none, proves nothing.
 * `proof` says, for the editor, which of these identified the item; `words` are the proving motion's own.
 */
export async function citedItem(supabase: SupabaseClient, matterId: number, ref: string, quote: string | null):
  Promise<{ item: number; words: string | null; proof: string }> {
  const [kind, raw] = ref.split(":");
  const id = Number(raw);
  if (!["item", "motion", "section"].includes(kind) || !Number.isSafeInteger(id) || id <= 0)
    throw new Error("the cited record is not an agenda item, a motion or a passage of minutes, so there is no entry to add");
  const cited = normalizeCitation(quote ?? "");
  type Motion = { id: number; agenda_item_id: number | null; text_content: string | null; result?: string | null };
  const wordsOf = (m: Motion) => normalizeCitation(m.text_content ?? "").replace(/[\s.,;:]+$/, "");
  // The quote holds the motion through to its end, or lies inside it. A quote about what came before that runs a
  // word or two into the motion ("... CARRIED 10.4 ... THAT") does not hold it.
  const inCited = (spans: [number, number][], text: string) => {
    for (let at = cited ? text.indexOf(cited) : -1; at >= 0; at = text.indexOf(cited, at + 1)) {
      const end = at + cited.length;
      if (spans.some(([from, to]) => from < end && at < to && (end >= to || at >= from))) return true;
    }
    return false;
  };
  if (kind === "motion") {
    const { data } = await supabase.from("motions").select("id, agenda_item_id, text_content").eq("id", id).maybeSingle();
    const motion = data as Motion | null;
    if (!motion?.agenda_item_id) throw new Error("the cited motion is not recorded under an agenda item, so there is no entry to add");
    // The quote is the motion, part of it, or the motion with its result as the tools print it.
    const text = normalizeCitation(motion.text_content ?? "");
    const covered = wordsOf(motion).length >= 10 && (wholeSpans(cited, wordsOf(motion)).length > 0 || inCited([[0, text.length]], text));
    return { item: motion.agenda_item_id, words: covered ? (motion.text_content ?? "").trim() : null, proof: "The cited motion is recorded under this item." };
  }
  // The cited record as one text, with the part of it that is a given motion's own line (an item prints its motions).
  let stored: number | null, meeting: number | null;
  let text = "", minutes = "";
  const lines = new Map<number, [number, number]>();
  const add = (piece: string, motion?: number) => {
    const from = text.length + (text ? 1 : 0);
    text += (text ? " " : "") + normalizeCitation(piece);
    if (motion) lines.set(motion, [from, text.length]);
  };
  if (kind === "section") {
    const { data } = await supabase.from("document_sections").select("agenda_item_id, section_title, section_text, documents(meeting_id)").eq("id", id).maybeSingle();
    if (!data) throw new Error("the cited minutes passage could not be found");
    const doc = (Array.isArray((data as any).documents) ? (data as any).documents[0] : (data as any).documents) as { meeting_id: number | null } | null;
    stored = (data as any).agenda_item_id ?? null;
    meeting = doc?.meeting_id ?? null;
    minutes = `${(data as any).section_title ?? ""}\n${(data as any).section_text ?? ""}`;
    add(minutes);
  } else {
    const [{ data: item }, { data: own }, { data: sections }] = await Promise.all([
      supabase.from("agenda_items").select("id, meeting_id").eq("id", id).maybeSingle(),
      supabase.from("motions").select("id, agenda_item_id, text_content, result").eq("agenda_item_id", id),
      supabase.from("document_sections").select("section_title, section_text").eq("agenda_item_id", id),
    ]);
    if (!item) throw new Error("the cited agenda item could not be found");
    stored = id;
    meeting = (item as any).meeting_id ?? null;
    for (const m of ((own || []) as Motion[]).sort((a, b) => a.id - b.id)) add(`MOTION motion:${m.id}: ${m.text_content} | RESULT: ${m.result || "not recorded"}`, m.id);
    for (const s of (sections || []) as any[]) add(`${s.section_title ?? ""}\n${s.section_text ?? ""}`);
  }
  const { data: all } = meeting ? await supabase.from("motions").select("id, agenda_item_id, text_content").eq("meeting_id", meeting) : { data: [] };
  const motions = ((all || []) as Motion[]).filter((m) => m.agenda_item_id && wordsOf(m).length >= 10).sort((a, b) => a.id - b.id);
  // Where each of the meeting's motions stands in the record: its own printed line, or its words in the minutes.
  const owned = [...lines.entries()];
  const placed = motions.map((m) => ({ m, spans: [...(lines.has(m.id) ? [lines.get(m.id)!] : []),
    ...wholeSpans(text, wordsOf(m)).filter(([from, to]) => !owned.some(([, [a, b]]) => from >= a && to <= b))] })).filter((p) => p.spans.length);
  const held = placed.filter((p) => inCited(p.spans, text)).map((p) => p.m);
  const items = [...new Set(held.map((m) => m.agenda_item_id!))];
  const left = "so which item to add is left for a person";
  const ownNamesOf = async () => {
    const [{ data: topic }, { data: filed }] = await Promise.all([
      supabase.from("matters").select("title, identifier").eq("id", matterId).maybeSingle(),
      supabase.from("agenda_items").select("title").eq("matter_id", matterId),
    ]);
    return [(topic as any)?.title, (topic as any)?.identifier, ...((filed || []) as any[]).map((i) => i.title)].flatMap((t) => instruments(t ? String(t) : ""));
  };
  if (items.length) {
    let chosen = held;
    if (items.length > 1 || held.length > 1) {
      const ownNames = await ownNamesOf();
      const mine = held.filter((m) => instruments(m.text_content).some((name) => ownNames.includes(name)));
      if (items.length > 1 && new Set(mine.map((m) => m.agenda_item_id)).size !== 1)
        throw new Error(`the quoted passage covers the motions of ${items.length} agenda items and the records do not show which is this topic's, ${left}`);
      if (mine.length) chosen = mine;
    }
    const wordings = [...new Set(chosen.map((m) => (m.text_content ?? "").trim()))];
    return {
      item: chosen[0].agenda_item_id!,
      // Several different motions under one item: the item is certain, and no one motion's words stand for it.
      words: wordings.length === 1 ? wordings[0] : null,
      proof: kind === "section" ? `The quoted minutes hold ${chosen.length === 1 ? "the motion" : "motions"} recorded under this item (${chosen.map((m) => "motion:" + m.id).join(", ")}).`
        : chosen[0].agenda_item_id === stored ? "The cited record is this item, and the quote is its own motion."
        : `The quoted words are this item's motion (${chosen.map((m) => "motion:" + m.id).join(", ")}), in minutes filed under another item.`,
    };
  }
  if (minutes && meeting) {
    // The motions the minutes print, each with the words that lead up to it since the vote before.
    let cursor = 0, before = 0;
    const printed = decisionBlocks(minutes).flatMap((block, i, blocks) => {
      const body = normalizeCitation(block.body ?? "");
      const at = body.length >= 10 ? text.indexOf(body, cursor) : -1;
      if (at < 0) return [];
      const lead = minutes.slice(i ? blocks[i - 1].end : 0, block.start);
      cursor = at + body.length;
      const found = { block, span: [at, cursor] as [number, number], lead, after: before };
      before = cursor;
      return [found];
    });
    let quoted = printed.filter((p) => inCited([p.span], text));
    if (quoted.length > 1) {
      const ownNames = await ownNamesOf();
      quoted = quoted.filter((p) => instruments(p.block.body).some((name) => ownNames.includes(name)));
    }
    if (quoted.length === 1) {
      const [{ block, lead }] = quoted;
      const { data: agenda } = await supabase.from("agenda_items").select("id, title, item_order").eq("meeting_id", meeting);
      const listed = ((agenda || []) as { id: number; title: string | null; item_order: string | null }[])
        .map((i) => ({ ...i, heading: foldedTitle(String(i.title ?? "").split("\n")[0]), names: instruments(i.title) }));
      const headings = lead.split("\n").map((line) => foldedTitle(unmarked(line))).filter(Boolean);
      const byHeading = listed.filter((i) => i.heading && !isHeadingOrder(i.item_order) && headings.includes(i.heading));
      // A bylaw or file number is evidence for an item only when no other item at the meeting carries it.
      const numbers = [...new Set([...instruments(lead), ...instruments(block.body)])].filter((name) => listed.filter((i) => i.names.includes(name)).length === 1);
      const byNumber = listed.filter((i) => i.names.some((name) => numbers.includes(name)));
      const namedItems = [...new Set([...byHeading, ...byNumber].map((i) => i.id))];
      if (namedItems.length > 1) throw new Error(`the minutes around the quoted motion name ${namedItems.length} agenda items and no motion row holds these words, ${left}`);
      if (namedItems.length === 1) {
        if (stored && stored !== namedItems[0]) throw new Error(`the minutes around the quoted motion name another agenda item than the one this passage is filed under, ${left}`);
        const why = byHeading.length ? "The minutes print this item's heading over the quoted motion" : `The quoted minutes name ${numbers.join(" and ")}, which only this item at the meeting is about`;
        // The motion's own words, without the seconder's name the minutes print in front of them.
        const body = (block.body ?? "").trim();
        const words = body.slice(/\bthat\b/i.exec(body)?.index ?? 0).slice(0, 600) || null;
        return { item: namedItems[0], words, proof: `${why}. None of the meeting's motion rows holds these words.` };
      }
    }
  }
  if (!stored) throw new Error(`the cited minutes passage is filed under no agenda item, no motion row holds the quoted words and the minutes around them name no one agenda item, ${left}`);
  if (placed.some((p) => p.m.agenda_item_id !== stored))
    throw new Error(`the cited record also holds another agenda item's motion and the quoted words are not part of any motion, ${left}`);
  const named = instruments(quote);
  if (named.length) {
    const { data: item } = await supabase.from("agenda_items").select("title").eq("id", stored).maybeSingle();
    const itemNames = [(item as any)?.title, ...motions.filter((m) => m.agenda_item_id === stored).map((m) => m.text_content)].flatMap((t) => instruments(t ? String(t) : ""));
    if (itemNames.length && !named.some((name) => itemNames.includes(name)))
      throw new Error(`the quoted words name ${named.join(" and ")}, which the item this record is filed under does not, ${left}`);
  }
  return { item: stored, words: null, proof: kind === "section" ? "The cited minutes passage is filed under this item, and no other item's motion is in it." : "The cited record is this item." };
}

/**
 * The timeline entry a cited record would add to a topic, read and never written. The item is the one the quoted
 * words prove (citedItem); nothing is searched or guessed. The passage shown under the entry is the record's own
 * words: the motion that proves the item, or the minutes passage itself; a passage from the item as the tools print
 * it (with their labels) is not shown to readers.
 * `onPage` is the entry the item already has on this topic, if any. Throws, in words for the editor, when there is no
 * one item to add.
 */
export async function citedStep(supabase: SupabaseClient, matterId: number, ref: string, quote: string | null):
  Promise<{ step: CitedStep; onPage: string | null; link: number | null }> {
  const { item: itemId, words, proof } = await citedItem(supabase, matterId, ref, quote);
  const [{ data: item }, { data: topic }, { data: link }] = await Promise.all([
    supabase.from("agenda_items").select("id, title, matter_id, meetings(municipality_id, meeting_date)").eq("id", itemId).maybeSingle(),
    supabase.from("matters").select("municipality_id").eq("id", matterId).maybeSingle(),
    supabase.from("matter_links").select("id, hidden").eq("matter_id", matterId).eq("agenda_item_id", itemId).eq("kind", "mention").maybeSingle(),
  ]);
  const meeting = (Array.isArray((item as any)?.meetings) ? (item as any).meetings[0] : (item as any)?.meetings) as { municipality_id: number; meeting_date: string | null } | null;
  if (!item || !topic || meeting?.municipality_id !== topic.municipality_id) throw new Error("the cited agenda item could not be found");
  const title = String(item.title || "Agenda item").split("\n")[0];
  const passage = words ?? (ref.startsWith("section:") ? quote?.slice(0, 600) : null) ?? null;
  return {
    step: { item: itemId, date: meeting?.meeting_date ?? null, label: mentionLabel(title), title, quote: passage, proof },
    onPage: item.matter_id === matterId ? `agenda-${itemId}` : link && !link.hidden ? `mention-${itemId}` : null,
    link: link?.id ?? null,
  };
}

/** Adds to each "missing decision" finding the exact entry it would put on the timeline, or why Fix can add none. */
export async function proposeSteps<T extends PageFlag>(supabase: SupabaseClient, matterId: number, flags: T[]): Promise<T[]> {
  return Promise.all(flags.map(async (flag) => {
    if (flag.source !== "investigation" || flag.finding !== "missing_outcome" || flag.key) return flag;
    try {
      const { step, onPage } = await citedStep(supabase, matterId, flag.research?.ref ?? "", flag.research?.quote ?? null);
      return onPage ? { ...flag, noStep: "The cited item is already an entry on this topic's timeline, so there is nothing to add." } : { ...flag, step };
    } catch (error) {
      const why = error instanceof Error ? error.message : "the entry could not be worked out";
      return { ...flag, noStep: why[0].toUpperCase() + why.slice(1) + "." };
    }
  }));
}

/**
 * Put the entry an editor approved on a topic's timeline: the step an agreed "missing decision" finding says the page
 * lacks. Only the entry that was shown with the finding is written: if the record now gives another item, title,
 * date or passage, nothing is added. It is linked as an accepted suggestion is, so it shows as "Discussed in another
 * item" until an editor files it as the topic's own step; the item stays on the topic that holds it. An item already
 * on the page is left as it is. Throws, in words for the editor, when nothing can be added.
 */
export async function linkCitedStep(supabase: SupabaseClient, matterId: number, ref: string, quote: string | null, userId: string,
  approved: CitedStep | null | undefined): Promise<{ key: string; title: string; added: boolean }> {
  if (!approved) throw new Error("no entry was shown for approval with this finding; press Check to investigate again");
  const { step, onPage, link } = await citedStep(supabase, matterId, ref, quote);
  if (onPage) return { key: onPage, title: step.title, added: false };
  // The reason the item was chosen is part of what was approved: if the records now prove it another way, check again.
  if ((["item", "date", "label", "title", "quote", "proof"] as const).some((field) => (step[field] ?? null) !== (approved[field] ?? null)))
    throw new Error("the record now gives a different entry from the one that was approved; press Check to investigate again");
  // An earlier "no" to this item (removed, or a rejected suggestion) is overtaken by the editor's approval of the
  // finding that cites it: the latest decision stands, and is recorded on the link like every other.
  const shown = { hidden: false, quote: step.quote, ...decided(userId, "accepted") };
  const { error } = link
    ? await supabase.from("matter_links").update(shown).eq("id", link)
    : await supabase.from("matter_links").insert({ matter_id: matterId, kind: "mention", agenda_item_id: step.item, source: "investigation", found_in: "item", ...shown });
  if (error) throw new Error("the entry could not be added");
  return { key: `mention-${step.item}`, title: step.title, added: true };
}

/** Hide a topic page from the public (or show it again): staff's call that the page shouldn't exist, like a lone
 * agenda line with nothing behind it. Lists, links and the sitemap skip it; the page is "not found" for the public. */
export async function setTopicHidden(supabase: SupabaseClient, matterId: number, hidden: boolean, userId: string) {
  const { data } = await supabase.from("matters").select("meta").eq("id", matterId).single();
  const meta = { ...((data?.meta || {}) as Record<string, unknown>) };
  if (hidden) Object.assign(meta, { hidden: "staff", hidden_by: userId, hidden_at: new Date().toISOString() });
  else if (meta.hidden === "staff") { delete meta.hidden; delete meta.hidden_by; delete meta.hidden_at; }
  const { error } = await supabase.from("matters").update({ meta }).eq("id", matterId);
  if (error) throw new Error("Could not change whether the page is hidden.");
}

export async function topicHidden(supabase: SupabaseClient, matterId: number) {
  const { data } = await supabase.from("matters").select("meta").eq("id", matterId).maybeSingle();
  return (data?.meta as Record<string, unknown> | null)?.hidden === "staff";
}
