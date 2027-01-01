import { withoutPassageLabels, type Passage, type PropertyPassages, type PropertyScope } from "./property-passages.server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { excerptText } from "./property-search.server";
import { splitLead } from "../lib/property-lead";
import type { PageEntry, ReadPage } from "./page-check.server";
import { bylawRecords } from "./bylaw-records.server";
import { createMatterTools } from "./matter-tools.server";
import { fetchAll, itemRecords, mapLimit, sentences, type Claim } from "./page-verify.server";
import { scopePropertySteps, STEP_FIELDS, type StepRow } from "./property-steps.server";
import { timelineDecision } from "../lib/timeline-story";
import type { PageFlag } from "../lib/page-review-types";
import { instruments, motionClaims } from "./record-decisions.server";
import { sourceRecordLines, sourcesFor, sourcesForMatters } from "./sources.server";

/**
 * The records behind an address page, kept apart by proposal. A lot usually carries several unrelated applications
 * (a road closure bylaw, a variance permit years earlier), so the page is not one story: each topic linked to the
 * address is its own CONTEXT, and so is each meeting item linked to it directly. A statement on the page belongs to
 * one context and can only be proved from that context's records.
 *
 * What goes in a context is what the site itself links, plus every step Council took on the topic's own bylaw or
 * file, read by rule from motions and minutes wherever they are filed (an adoption under the minutes' Bylaws heading
 * has no motion row of its own). Nothing is gathered by location: not the lots next door, not other numbers on the
 * street, and not a closed meeting held the same night, which the record never ties to an address.
 */
export type PropertyEvidence = {
  propertyAddress: string;
  claims: Claim[];
  propertyConflicts: PageFlag[];
  records: string;
  /** Each context's own records, by context key ("matter-886", "item-7277"). */
  contexts: Map<string, string>;
  passages: PropertyPassages;
  scopes: Map<string, PropertyScope>;
  /** Why the retrieval is known to be partial, in words an editor can act on. Empty when nothing is known missing. */
  incomplete: string[];
  meetingIds: number[];
};

const MAX_TOPICS = 12;
const MAX_MENTIONS = 40;
const MAX_INSTRUMENTS = 4;
const MAX_DECISIONS = 100;

const squash = (s: string | null | undefined) => String(s || "").replace(/\s+/g, " ").trim();
const tidy = (s: string | null | undefined) => squash(s).replace(/\s+([.,;:!?])/g, "$1").toLowerCase();

/** Whether a record ref ("section:11654", "motion:12", "item:6206", "source:31") is one of a context's own records. */
export function refInContext(ref: string, context: string): boolean {
  const [kind, id] = ref.split(":");
  if (!/^\d+$/.test(id || "")) return false;
  if (kind === "item") return context.includes(`ITEM ${id} (`);
  if (kind === "motion") return new RegExp(`MOTION ID: ${id}\\b|\\bmotion:${id}\\b`).test(context);
  if (kind === "section" || kind === "source") return new RegExp(`\\b${kind}:${id}\\b`).test(context);
  return false;
}

/**
 * What one timeline row is about: the row's own words and, when they name no permit or bylaw, its meeting item's
 * title and motions. A topic can hold several permits over the years (a 2020 permit issued in 2023, its successor
 * noticed in 2026), so the topic's title and the rest of its records do not say which one a row means. Report and
 * minutes text is left out: a report's title can be wrong, and minutes text may concern other items.
 */
function rowSubject(text: string, records: string, itemId: number, mention?: Map<string, Passage>): string {
  const shown = squash(text);
  if (instruments(shown).length) return shown;
  const block = withoutPassageLabels(records).split(/(?=^ITEM \d+ \()/m).find((b) => b.startsWith(`ITEM ${itemId} (`)) || "";
  // A standalone "Bylaws" mention can display a document excerpt from an
  // omnibus item with one imported vote on a *different* file. For that
  // excerpt alone, identify its unique attached text instead of inheriting
  // an unrelated vote. Never infer an outcome or reinterpret a headline.
  const excerpt = shown.match(/^Bylaws · [“"]\s*…?(.{30,}?)…?\s*[”"]$/i)?.[1];
  if (mention && excerpt && /^ITEM \d+ \([^)]+\): (?:\d+\. )?BYLAWS$/i.test(block.split("\n")[0])) {
    // The printed excerpt can cross a span boundary or include a flattened table.
    const sections = new Map([...mention.values()].filter(p => p.ref.startsWith("section:") &&
      p.heading.startsWith(`ITEM ${itemId} (`)).map(p => [p.ref, p.record.slice(p.heading.length)]));
    const matches = [...sections.values()].filter(text => tidy(excerptText(text)).includes(tidy(excerpt)));
    const names = matches.length === 1 ? instruments(matches[0]) : [];
    if (names.length === 1) return shown + "\n" + names[0];
  }
  return [shown, ...block.split("\n").filter((line, i) => i === 0 || /^\s*MOTION\b/.test(line))].join("\n");
}

/** An unnumbered standalone item can be a packet of notices or draft
 * bylaws on multiple files, not the first motion imported under it.
 * Keep exact file/address matches as identity metadata, not outcome proof. */
function omnibusMention(text: string, records: string, itemId: number, index: Map<string, Passage> | undefined, address: string) {
  const heading = withoutPassageLabels(records).split("\n", 1)[0];
  if (!index || instruments(text).length || instruments(heading).length || / · [“"]/.test(text)) return;
  const sections = [...index.values()].filter(p => p.ref.startsWith("section:") &&
    p.heading.startsWith(`ITEM ${itemId} (`));
  const wanted = tidy(address);
  if (!wanted) return;
  if (new Set(sections.flatMap(p => instruments(p.quote))).size < 2) {
    // Older imports leave the full notices packet unattached. Use only
    // a unique same-meeting section whose leading primary heading is
    // exactly this agenda item, with multiple subitems and our address.
    // A later mention of the title or an adjacent section is not enough.
    const title = heading.match(/^ITEM \d+ \([^)]+\):\s*(.+)$/)?.[1];
    const date = heading.match(/\((\d{4}-\d{2}-\d{2})\)/)?.[1];
    if (title && date) {
      const escaped = title.replace(/[.*+?^\${}()|[\]\\]/g,"\\$&");
      const start = new RegExp("^\\s*#{1,6}\\s+(?:\\d+(?:\\.\\d+)*\\.?\\s+)?" + escaped + "(?=\\s+#{1,6}\\s+)","i");
      const groups = new Map<string,Passage[]>();
      for (const p of index.values()) {
        if (!p.heading.startsWith(`SECTION ${p.ref.slice(8)} (${date}): Unattached minutes `) ||
            !start.test(p.record.slice(p.heading.length))) continue;
        groups.set(p.ref,[...(groups.get(p.ref) ?? []),p]);
      }
      const matches = [...groups.values()].filter(group=>
        new Set(group.flatMap(p=>instruments(p.quote))).size >= 2 &&
        group.some(p=>tidy(p.quote).includes(wanted)));
      if (matches.length === 1) sections.push(...matches[0]);
    }
  }
  if (new Set(sections.flatMap(p => instruments(p.quote))).size < 2) return;
  const own = [...sections,...[...index.values()].filter(p=>p.ref.startsWith("motion:") && p.heading.startsWith(`ITEM ${itemId} (`))].filter(p => {
    const source = tidy(p.quote);
    const at = source.indexOf(wanted);
    return instruments(p.quote).length <= 1 && at >= 0 && (at === 0 || !/\w/.test(source[at - 1])) &&
      !/\w/.test(source[at + wanted.length] ?? "");
  });
  const localFiles = [...new Set(own.flatMap(p => {
    const named = instruments(p.quote);
    return named.length === 1 ? named : [];
  }))];
  return { address, localFiles, localSelectors: own.map(p => p.selector ?? p.ref) };
}

/** Every step the motions and minutes record on a topic's own bylaws and files, one cited line each. */
async function ruleDecisions(supabase: SupabaseClient, matterId: number, names: string[]): Promise<{ text: string; incomplete: string[] }> {
  const incomplete: string[] = [];
  if (!names.length) return { text: "", incomplete };
  let tool: Awaited<ReturnType<typeof createMatterTools>>;
  try { tool = await createMatterTools(supabase, matterId); }
  catch { return { text: "", incomplete: [`the decisions on ${names.join(", ")} couldn't be looked up`] }; }
  if (names.length > MAX_INSTRUMENTS) incomplete.push(`only ${MAX_INSTRUMENTS} of this topic's ${names.length} bylaws and files were looked up`);
  const blocks: string[] = [];
  for (const name of names.slice(0, MAX_INSTRUMENTS)) {
    const rows: any[] = [];
    try {
      for (let cursor: string | null = "0"; cursor !== null && rows.length < MAX_DECISIONS;) {
        const page = (await tool.call("decisions", { identifier: name, cursor })) as any;
        rows.push(...page.rows);
        if (page.incomplete) incomplete.push(`the search for ${name} was cut off before every record was read`);
        cursor = page.next;
        if (cursor !== null && rows.length >= MAX_DECISIONS) incomplete.push(`only the first ${MAX_DECISIONS} steps on ${name} were read`);
      }
    } catch {
      incomplete.push(`the decisions on ${name} couldn't be looked up`);
      continue;
    }
    if (!rows.length) continue;
    const label = (r: any) => r.conflict ? `RECORD CONFLICT, not proof of either step (${r.conflict})`
      : r.kind === "consent" ? "CONSENT TO ANOTHER BODY'S BYLAW, not an adoption by Council"
      : r.decided ? "DECISION"
      : r.kind === "proposed" ? `PROPOSAL ONLY, not the step it proposes${r.proposes ? ` (${r.proposes})` : ""}`
      : r.kind === "condition" ? "CONDITION attached to a step"
      : r.conditional ? "CONDITIONAL STEP, not final until its condition is met"
      : "NOT A DECISION (defeated, or no result printed)";
    // One RECORD line per step, headed by its own ref, so a quote from it is cited to that motion or minutes section
    // (citation-gate.server.ts reads "RECORD <ref>" as a record's heading).
    blocks.push([`STEPS ON ${name}, READ BY RULE FROM MOTIONS AND MINUTES AT EVERY MEETING:`,
      ...rows.map((r) => `RECORD ${r.ref} (${r.date ?? "no date"}; ${label(r)} on ${name}, read by rule: ${[r.kind, ...(r.stages || [])].join(" ")}; ${r.result || "no result printed"}` +
        `${r.filed_under_this_topic ? "" : "; not filed under this topic's own items"}): "${squash(r.quote)}"`)].join("\n"));
  }
  return { text: blocks.join("\n"), incomplete: [...new Set(incomplete)] };
}

/** The statements an address page makes and the records behind each, by context; null when there is no such address. */
export async function propertyEvidence(supabase: SupabaseClient, slug: string, page?: ReadPage | PageEntry[]): Promise<PropertyEvidence | null> {
  const { data: property, error } = await supabase.from("properties").select("id, slug, address, civic_number, street, meta").eq("slug", slug).maybeSingle();
  if (error) throw new Error("Could not load the address");
  if (!property) return null;
  const incomplete: string[] = [];
  const links = await fetchAll<{ matter_id: number | null; agenda_item_id: number | null }>((from, to) =>
    supabase.from("property_links").select("matter_id, agenda_item_id").eq("property_id", property.id).eq("hidden", false).order("id").range(from, to));
  const matterIds = [...new Set(links.map((l) => l.matter_id).filter((x): x is number => x != null))];
  const matterRows = matterIds.length ? await fetchAll<any>((from, to) => supabase.from("matters")
    .select("id, slug, title, identifier, status, plain_english_summary, meta, merged_into").in("id", matterIds).order("id").range(from, to)) : [];
  // What the page shows: a merged or hidden topic has no card and no rows on it.
  const visible = matterRows.filter((m) => !m.merged_into && !m.meta?.hidden);
  const topics = visible.slice(0, MAX_TOPICS);
  if (visible.length > topics.length) incomplete.push(`only ${MAX_TOPICS} of the ${visible.length} topics at this address were read`);
  const stepRows = topics.length ? await fetchAll<StepRow>((from, to) => supabase.from("agenda_items")
    .select(STEP_FIELDS).in("matter_id", topics.map((t) => t.id)).order("id").range(from, to)) : [];
  const direct = [...new Set(links.map(l => l.agenda_item_id).filter((x): x is number => x != null))];
  const { steps, elsewhere, incomplete: partialScope } = await scopePropertySteps(supabase, property, topics, stepRows, direct);
  if (partialScope) incomplete.push("some bylaws could not be checked for which properties they affect");
  // A staff-hidden step must not reappear as a standalone mention.
  const stepIds = new Set(stepRows.map(s => s.id));
  const allMentions = direct.filter(id => !stepIds.has(id) && links.some(l => !l.matter_id && l.agenda_item_id === id));
  const mentions = allMentions.slice(0, MAX_MENTIONS);
  if (allMentions.length > mentions.length) incomplete.push(`only ${MAX_MENTIONS} of the ${allMentions.length} meeting items linked to this address were read`);

  const [ownSources, topicSources] = await Promise.all([
    sourcesFor(supabase, { propertyId: property.id }, () => incomplete.push("the address's linked sources couldn't be read")),
    sourcesForMatters(supabase, topics.map((t) => t.id), () => incomplete.push("the linked topics' sources couldn't be read")),
  ]);
  const contexts = new Map<string, string>();
  const passages: PropertyPassages = new Map();
  const scopes = new Map<string, PropertyScope>();
  const collect = (key: string, files:string[] = []): [Map<string,Passage>, PropertyScope] => {
    const index = new Map<string, Passage>();
    passages.set(key, index);
    const scope = { civic_number:property.civic_number, street:property.street, files, deferred:new Map() };
    scopes.set(key,scope);
    return [index, scope];
  };
  const covered = new Set<number>();
  const meetingIds = new Set<number>();
  const headings = new Map<string, string>();
  const aboutOf = new Map<string, string[]>();  // context -> the bylaws and files it is about
  await mapLimit(topics, 3, async (t) => {
    const own = steps.filter((s) => s.matter_id === t.id).map((s) => s.id);
    const names = instruments([t.identifier, t.title].filter(Boolean).join("\n"));
    const [records, bylaws, decided] = await Promise.all([itemRecords(supabase, own, ...collect(`matter-${t.id}`, names)), bylawRecords(supabase, t.id, () => incomplete.push(`${squash(t.title)}: linked bylaws couldn't be read`)), ruleDecisions(supabase, t.id, names)]);
    records.covered.forEach((id) => covered.add(id));
    records.meetingIds.forEach((id) => meetingIds.add(id));
    incomplete.push(...decided.incomplete.map((why) => `${squash(t.title)}: ${why}`));
    aboutOf.set(`matter-${t.id}`, names);
    headings.set(`matter-${t.id}`, `CONTEXT matter-${t.id}: the topic "${squash(t.title)}"${names.length ? ` (its own bylaws and files: ${names.join(", ")})` : ""}`);
    contexts.set(`matter-${t.id}`, [records.text, decided.text, bylaws, sourceRecordLines(topicSources.get(t.id) || [])].filter(Boolean).join("\n\n"));
  });
  await mapLimit(mentions, 4, async (id) => {
    const records = await itemRecords(supabase, [id], ...collect(`item-${id}`));
    records.covered.forEach((x) => covered.add(x));
    records.meetingIds.forEach((x) => meetingIds.add(x));
    headings.set(`item-${id}`, `CONTEXT item-${id}: one meeting item linked to this address, not part of a topic above`);
    contexts.set(`item-${id}`, records.text);
    aboutOf.set(`item-${id}`, instruments(records.text.split("\n", 1)[0]));
  });
  const ordered = [...topics.map((t) => `matter-${t.id}`), ...mentions.map((id) => `item-${id}`)].filter((key) => contexts.get(key));
  const addressSources = sourceRecordLines(ownSources);
  const records = ordered.length || addressSources ? [
    `ADDRESS: ${property.address}`,
    ...ordered.map((key) => `${headings.get(key)}\n${contexts.get(key)}\nEND OF CONTEXT ${key}`),
    addressSources,
  ].filter(Boolean).join("\n\n") : "";

  // The statements: what the page shows, each tied to the one context it is about.
  const entries = page ? (Array.isArray(page) ? page : page.entries) : null;
  const shownIn = (text: string | null | undefined, where: string | null | undefined) => !!squash(text) && tidy(where).includes(tidy(text));
  const claims: Claim[] = [];
  const propertyConflicts: PageFlag[] = [];
  const lead = splitLead(property.meta?.summary).body;
  const body = page && !Array.isArray(page) ? page.body : null;
  if (lead && body !== null && !shownIn(lead, body)) incomplete.push("the lead changed between reading the page and loading its records");
  for (const [i, sentence] of sentences(lead).entries()) {
    // The lead is about the address as a whole, so any of its contexts may back it.
    if (body === null || shownIn(sentence, body)) claims.push({ id: `lead-${i}`, key: null, subject: sentence, text: `Lead of the page: ${sentence}` });
  }
  for (const t of topics) {
    const key = `matter-${t.id}`;
    const card = entries?.find((e) => e.key === key)?.text;
    if (entries && !card) continue;
    const title = squash(t.title);
    const first = sentences(t.plain_english_summary || "")[0] || squash(t.plain_english_summary);
    // The badge sits before the title on the card; a status word inside the title is not the badge.
    if (t.status && (!card || shownIn(t.status, card.split(title)[0])))
      claims.push({ id: `${key}-badge`, key, context: key, subject: t.status, text: `Status badge on the card for the topic "${title}": ${t.status}` });
    if (first && (!card || shownIn(first, card)))
      claims.push({ id: `${key}-summary`, key, context: key, subject: first, text: `What the page says the topic "${title}" is: ${first}` });
    if (t.meta?.status_line && (!card || shownIn(t.meta.status_line, card)))
      claims.push({ id: `${key}-stands`, key, context: key, subject: squash(t.meta.status_line), text: `Where the page says the topic "${title}" stands: ${squash(t.meta.status_line)}` });
  }
  let uncovered = 0;
  for (const e of entries || []) {
    const step = e.key.match(/^step-(\d+)$/);
    const item = e.key.match(/^item-(\d+)$/);
    if (step) {
      const id = Number(step[1]);
      // Rechecking older HTML must not silently skip the very row that is wrong.
      const other = elsewhere.get(id);
      if (other) {
        const reason = `${other.bylaw} names only ${other.address}, not ${property.address}. This step belongs to the wider topic, not this lot.`;
        propertyConflicts.push({ key: e.key, problem: "different_story", excerpt: e.text, verdict: null, reason,
          research: { verdict: "contradicted", verified: true, ref: other.ref, quote: other.quote, explanation: reason } });
        continue;
      }
      const row = steps.find(s => s.id === id);
      if (!row) continue;
      if (!covered.has(row.id)) { uncovered++; continue; }
      const title = squash(topics.find((t) => t.id === row.matter_id)?.title);
      const context = "matter-" + row.matter_id;
      const { outcome, decisive } = timelineDecision(row.motions);
      const badge = /^(Passed|Defeated|Postponed|Amendment passed|Amendment defeated|Deferral defeated) · /.exec(squash(e.text));
      const vote = decisive && passages.get(context)?.get("motion:" + decisive.id);
      let decision: Claim["decision"];
      let shown = squash(e.text);
      if (badge && outcome && decisive?.text_content && decisive.result && vote && (row.motions?.length || 0) > 1) {
        const words = squash(decisive.text_content);
        const result = decisive.result;
        if (!squash(vote.quote).startsWith(`${words} | RESULT: ${result} |`)) {
          incomplete.push(`the vote on item ${row.id} changed during the check`);
        } else {
          decision = { ref: vote.ref, words, result, meetingId: vote.meetingId };
          if (badge[1] !== outcome.label && !motionClaims(words, result, row.title).some(c => c.conflict)) {
            // The badge is generated, not part of the written headline. Check the
            // headline too, without inviting a model to overrule the vote record.
            const reason = `The main vote was “${outcome.label}”, not “${badge[1]}”. A separate motion on this item does not decide the main question.`;
            propertyConflicts.push({ key: e.key, problem: "wrong_detail", excerpt: e.text, verdict: null, reason,
              research: { verdict: "contradicted", verified: true, ref: vote.ref, quote: vote.quote, explanation: reason } });
            shown = shown.slice(badge[0].length);
          }
        }
      }
      const displayedVote = /^(Passed|Defeated|Postponed|Amendment passed|Amendment defeated|Deferral defeated) · /.exec(shown);
      const timeline = displayedVote ? { badge: displayedVote[1], narrative: shown.slice(displayedVote[0].length) } : undefined;
      claims.push({ id: e.key, key: e.key, context, decision, timeline, subject: rowSubject(shown, contexts.get(context) || "", row.id),
        text: `Timeline row for item ${row.id} at ${property.address}, a step of the topic "${title}"` +
          `${decision ? " (main vote: " + decision.ref + ")" : ""}: ${shown}` });
    } else if (item && mentions.includes(Number(item[1]))) {
      if (!covered.has(Number(item[1]))) { uncovered++; continue; }
      const records = contexts.get(e.key) || "";
      const index = passages.get(e.key);
      const omnibus = omnibusMention(e.text, records, Number(item[1]), index, property.address);
      claims.push({ id: e.key, key: e.key, context: e.key, ...(omnibus ? {omnibus} : {}),
        subject: omnibus ? squash(e.text) : rowSubject(e.text, records, Number(item[1]), index),
        text: `Timeline row for meeting item ${item[1]}${omnibus ? " on the page for " + property.address : ""}: ${squash(e.text)}` });
    }
  }
  if (uncovered) incomplete.push(`${uncovered} ${uncovered === 1 ? "row on the page has" : "rows on the page have"} no minutes, motions or reports behind ${uncovered === 1 ? "it" : "them"}`);
  for (const claim of claims) if (claim.context && aboutOf.get(claim.context)?.length) claim.about = aboutOf.get(claim.context);
  return { propertyAddress:property.address, claims, propertyConflicts, records, contexts, passages, scopes, incomplete: [...new Set(incomplete)], meetingIds: [...meetingIds] };
}

/** Added to the verifier's instructions when the records come in contexts. */
export const PROPERTY_VERIFY_GUIDANCE = `This page is about one address, and the RECORDS are split into CONTEXTS: each is a separate proposal (or one
meeting item) the site links to the address. Separate applications share a lot all the time. Judge each statement
only against the context it names: a decision in one context says nothing about another, and a quote from another
context is not a source for it. The property's ADDRESS is authoritative for what land is being checked:
a fact on a topic linked to this page is not automatically a fact about this parcel. Verify its application
at this address, accounting for genuinely shared projects/multiple street frontages. Cite the primary passage
that links a bare numbered vote to the same file and land. Nothing outside these contexts is evidence: not another address, and not a closed
meeting held the same night, which the record never ties to an address.
A shared topic can include decisions about other lots. For timeline rows check which address the decision
affects, not only whether Council passed it. Separate amendments and deferrals are NOT the main vote. When
a main vote is identified, cite that exact motion for its outcome and tally, not a vote on a different question.
Machine labels on RECORD lines (such as DECISION or PROPOSAL ONLY, "read by rule") are search hints, not verdicts.
Read the original motion, result and context. Determine the precise step taken and which action each condition
qualifies. A carried decision that imposes conditions on a later step is still a decision; authorization does not
prove later implementation. Only flag conflicts that the actual record supports.
An adopted bylaw is only that. Adopting a road closure or a rezoning does not show land was sold, transferred,
subdivided or built on: a statement that it was needs a record that says so, and a fix must not add one. An agreement or intention to sell is not a completed sale.
For each supported statement, return citations: the IDs printed in [cite ID] labels, not the words or brackets.
Each passage is enclosed in [cite ID] ... [end ID]. Use that ID, not the following passage's ID.
Use the smallest set establishing ALL details, including different dates or steps and any quoted report extract.
If a motion just names a bylaw number, include the exact minutes passage or report linking that number to
the subject. Do not cite neighbouring votes or background about a different application.
For example, a vote may prove a permit was issued but not the use or the existing conditions of a building;
cite the report(s) for those facts too. Reuse a passage for each claim it helps prove.
An item title or notes alone are never sufficient. For votes prefer a motion with RESULT or a minutes passage
including the operative words and CARRIED. Use multiple IDs rather than splicing quotes with ellipses.
Leave source null when citing IDs. For contradictions give the exact unbroken words in source as before.`;
