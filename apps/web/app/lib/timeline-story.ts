/**
 * Which borrowed entries a topic's timeline shows, and which of its own entries are repeats.
 *
 * A related topic ("Background") is linked because it shares a name or address, which says nothing about whether it
 * is the same project: the 2010 cinema sign variances at 2945 Jacklin Road are not the 2017 vehicle showroom there.
 * Its entries join the timeline only when the two are one project: they share a bylaw or application number, or an
 * editor confirmed the link. Otherwise the related topic stays in the Background list, one click away.
 */

import { isMeetingTimeExtension, normalizeMotionResult, withoutFoldedMotions } from "./motion-utils";
import type { Outcome } from "./timeline-entry";
import { writtenLetters } from "./written";

// City-wide bylaws that nearly every application cites; they never identify a project (pipeline CITY_WIDE_BYLAWS).
const CITY_WIDE = new Set(["300", "1000", "500", "1200", "2200", "1160", "1250", "33", "34", "209"]);
const BYLAW = /\bbylaws?\s+(?:nos?\.?\s*)?(\d+(?:\s*(?:,|&|and)\s*\d+)*)/gi;
const APPLICATION = /\b[A-Z]{1,5}-?\d{2}-\d{2,5}[A-Z]?\b/g;

/** The bylaw and application numbers an identifier names ("Bylaw No. 1314; File No. Z-10-12"). */
export function projectNumbers(identifier: string | null | undefined): Set<string> {
  const text = String(identifier || "");
  const out = new Set<string>();
  for (const m of text.matchAll(BYLAW)) {
    for (const n of m[1].match(/\d+/g) || []) if (!CITY_WIDE.has(n)) out.add(`bylaw ${n}`);
  }
  for (const m of text.matchAll(APPLICATION)) out.add(m[0].toUpperCase().replace(/-(?=\d{2}-)/, ""));
  return out;
}

export function sameProject(a: Iterable<string | null | undefined>, b: string | null | undefined): boolean {
  const theirs = projectNumbers(b);
  if (!theirs.size) return false;
  for (const identifier of a) for (const n of projectNumbers(identifier)) if (theirs.has(n)) return true;
  return false;
}

/** How a linked entry (another agenda item where this topic came up) is labelled on the timeline, from its title. */
export function mentionLabel(title: string | null | undefined) {
  const t = (title || "").toLowerCase();
  if (t.includes("notice of motion")) return "Notice of motion";
  if (t.includes("public participation") || t.includes("public input") || t.includes("question period")) return "Public comment";
  if (t.includes("presentation")) return "Presentation";
  if (t.includes("delegation")) return "Delegation";
  if (t.includes("correspondence") || t.includes("petition")) return "Correspondence";
  // Another agenda item where this topic came up (a meeting's item on something else that names it).
  return "Discussed in another item";
}

type Link = { source?: string | null; review?: string | null };

/** Whether a related topic's entries belong on this topic's timeline. */
export function showsInTimeline(link: Link | undefined, ownIdentifiers: (string | null | undefined)[], related: { identifier?: string | null }) {
  if (link?.source === "reviewed_official_history" || link?.review === "accepted") return true;
  return sameProject(ownIdentifiers, related.identifier);
}

const STAGES: [RegExp, string][] = [
  [/\bfirst,? second,? (?:and|&) third\b|\bthree readings\b/i, "1-2-3"],
  [/\bsecond (?:and|&) third\b/i, "2-3"],
  [/\bfirst\b/i, "1"],
  [/\bsecond\b/i, "2"],
  [/\bthird\b/i, "3"],
  [/\badopt(?:ion|ed)\b/i, "adopt"],
];

/** The reading stage an entry is about, from its headline or title: "first", "second and third", "adoption". */
export function readingStage(text: string | null | undefined): string | null {
  const t = String(text || "");
  if (!/\breading|\badopt/i.test(t)) return null;
  for (const [re, stage] of STAGES) if (re.test(t)) return stage;
  return null;
}

const bylawNumbers = (text: string | null | undefined) =>
  new Set([...String(text || "").matchAll(/\bbylaw\s+(?:no\.?\s*)?(\d{3,5})\b/gi)].map((m) => m[1]));

type Entry = { kind: string; item?: any };

/**
 * Same-meeting repeats: "Bylaw listed for first reading" next to "First reading given" for the same bylaw at the
 * same meeting is one step. The "listed" entry (an agenda line with no decision of its own) is left out; both
 * records stay on the topic.
 */
export function collapseListedReadings<T extends Entry>(entries: T[], headlines: Record<string, string> = {}): T[] {
  const primary = entries.filter((e) => e.kind === "primary" && e.item);
  const headline = (e: T) => headlines[String(e.item.id)] || "";
  const isListed = (e: T) => /\blisted\b/i.test(headline(e));
  const stageOf = (e: T) => readingStage(`${headline(e)} ${String(e.item.title || "").split("\n")[0]}`);
  const sameBylaw = (a: T, b: T) => {
    const x = bylawNumbers(a.item.title), y = bylawNumbers(b.item.title);
    return !x.size || !y.size || [...x].some((n) => y.has(n));
  };
  const drop = new Set<number>();
  for (const a of primary) {
    const stage = isListed(a) ? stageOf(a) : null;
    if (!stage) continue;
    if (primary.some((b) => b !== a && b.item.meeting_id === a.item.meeting_id && !isListed(b) && stageOf(b) === stage && sameBylaw(a, b))) {
      drop.add(a.item.id);
    }
  }
  return drop.size ? entries.filter((e) => !(e.kind === "primary" && e.item && drop.has(e.item.id))) : entries;
}

const REPORT = /^\s*(?:\d+[.)]?\s*)?(?:staff\s+)?(?:report|application|memo|memorandum|request)\b/i;
const motionText = (item: any) => (item.motions || []).map((m: any) => `${m.text_content || ""} ${m.plain_english_summary || ""}`).join(" ");
const hasSpeakers = (item: any) => Boolean(item.meta?.participation?.speakers?.length || writtenLetters(item.meta?.written_participation).length);

type TimelineMotion = {
  id?: number; text_content?: string | null; result?: string | null; disposition?: string | null;
  meta?: { amended_by?: number; duplicate_of?: number } | null;
};

/** Classify the question that was put, not the fate of the project. In the minutes a failed
 * request to bring a bylaw back next meeting can sit beside a carried reading on the very
 * same item. Even both disposition fields can read 'Substantive'. Conversely many actual
 * readings are filed as 'Procedural' or 'Amended', so neither is a reliable exclusion. */
function motionRole(m: TimelineMotion) {
  const text = (m.text_content ?? "").replace(/\s+/g, " ").trim();
  const action = text.replace(/^(?:motion to |(?:that )?(?:the )?(?:council|committee(?: of the whole)?)[: ]+)(?:at \d+:\d+ [ap]m,? )?/i, "");
  if ((!m.result && /^public hearing opened\b/i.test(text)) || isMeetingTimeExtension(m) || /^(?:adjourn (?:the |this )?meeting|(?:take )?(?:a )?(?:[\w-]+ )?recess)(?: for \w+ minutes?)?[.!;]?$/i.test(action)) return "meeting";
  if (/^(?:amendment\s*:|motion \(amendment\b|(?:that )?(?:the )?(?:main |preceding )?motion be amended\b|amend (?:the )?(?:main |preceding )?motion\b)/i.test(action)) return "amendment";
  if (/^(?:deferred|tabled|postponed)$/i.test(m.disposition ?? "") ||
      /^(?:defer|table|postpone)\b/i.test(action)) return "delay";
  // A referral or request to bring a report back is itself a decision.
  // Only its failure beside an operative main vote is a secondary question;
  // a carried referral can advance a project rather than postpone it.
  if (/^referred$/i.test(m.disposition ?? "") || /^refer\b/i.test(action) ||
      /^(?:direct staff to )?bring (?:back |forward )?[^;]+? (?:back )?to (?:the |a )?(?:following|next|future|subsequent) (?:council |committee )?meeting\b/i.test(action)) return "referral";
  return "main";
}

function motionVote(m: TimelineMotion) {
  const result = m.result?.trim().toUpperCase();
  if (!result) return null;
  if (/^(?:APPROVED|ADOPTED)$/.test(result)) return "passed";
  if (result === "LOST") return "failed";
  if (/^(?:DEFERRED|POSTPONED)\.?$/.test(result)) return "tabled";
  return normalizeMotionResult(result);
}

/** Only a vote on the main question can give an item a bare Passed/Defeated badge.
 * Preserve the decisive row too, so the verifier can test exactly that vote. Never
 * use row order as a tiebreaker, or infer a result from an unrecorded vote. */
export function timelineDecision<T extends TimelineMotion>(motions: T[] | null | undefined): { outcome: Outcome | null; decisive?: T } {
  const votes = withoutFoldedMotions(motions ?? [])
    .map(m => ({ m, role: motionRole(m), vote: motionVote(m) }))
    .filter(v => v.vote !== "withdrawn");
  const main = votes.filter(v => v.role === "main");
  const delay = votes.filter(v => v.role === "delay");
  const referrals = votes.filter(v => v.role === "referral");
  const amendments = votes.filter(v => v.role === "amendment");
  // A carried deferral can leave the unvoted main question on the table.
  // A failed one never establishes what happened to the main question.
  const deferred = delay.filter(v => v.vote === "passed" || v.vote === "tabled");
  const operative = [...main, ...referrals.filter(v => !main.length || v.vote !== "failed")];
  const primary = deferred.length && !operative.some(v => v.vote) ? deferred
    : operative.length ? [...operative, ...delay.filter(v => v.vote !== "failed")]
    : delay.length ? delay : amendments;
  if (!primary.length) return { outcome: null };
  const results = new Set(primary.map(({ vote, role }) => {
    if (vote === "tabled" || (vote === "passed" && role === "delay")) return "Postponed";
    if (vote !== "passed" && vote !== "failed") return null;
    if (role === "delay") return "Deferral defeated";
    if (role === "amendment") return vote === "passed" ? "Amendment passed" : "Amendment defeated";
    return vote === "passed" ? "Passed" : "Defeated";
  }));
  const known = [...results].filter(Boolean);
  if (known.length > 1) return { outcome: { label: "Mixed votes", variant: "muted" } };
  const label = known[0];
  if (!label || results.has(null)) return { outcome: null };
  const variant = label === "Passed" ? "success" : label === "Defeated" ? "danger" : label === "Postponed" ? "warning" : "muted";
  return { outcome: { label, variant }, decisive: primary.length === 1 ? primary[0].m : undefined };
}

export function outcomeOf(motions: TimelineMotion[] | null | undefined): Outcome | null {
  return timelineDecision(motions).outcome;
}

/**
 * One meeting's handling of a topic, filed as two agenda items, is one step: the staff report next to the bylaw
 * reading it recommended (the report has no decision of its own), or two items giving the same readings to the same
 * bylaw. The folded item's documents join the step it folds into (``folded``); both records stay on the topic.
 * A public hearing, or anything with speakers or letters, is a step of its own and never folded.
 */
export function foldSameMeetingSteps<T extends Entry & { folded?: any[] }>(entries: T[], headlines: Record<string, string> = {}): T[] {
  const primary = entries.filter((e) => e.kind === "primary" && e.item?.meeting_id != null);
  const stage = (e: T) => readingStage(`${headlines[String(e.item.id)] || ""} ${motionText(e.item)}`);
  const title = (e: T) => String(e.item.title || "").split("\n")[0];
  const sameBylaw = (a: T, b: T) => {
    const x = bylawNumbers(`${a.item.title} ${motionText(a.item)}`), y = bylawNumbers(`${b.item.title} ${motionText(b.item)}`);
    return !x.size || !y.size || [...x].some((n) => y.has(n));
  };
  const foldable = (e: T) => !hasSpeakers(e.item) && !/\bhearing\b/i.test(`${title(e)} ${headlines[String(e.item.id)] || ""}`);
  const into = new Map<T, T>();
  for (const a of primary) {
    if (!foldable(a)) continue;
    const others = primary.filter((b) => b !== a && b.item.meeting_id === a.item.meeting_id && !into.has(b) && sameBylaw(a, b));
    let target: T | undefined;
    if (!(a.item.motions || []).length && REPORT.test(title(a))) {
      target = others.find((b) => (b.item.motions || []).length > 0);
    } else if (stage(a)) {
      // The same readings twice: keep the item whose motion says more (the report's carries its other directions).
      target = others.find((b) => stage(b) === stage(a) && motionText(b.item).length >= motionText(a.item).length);
    }
    if (target && into.get(target) !== a) into.set(a, target);
  }
  if (!into.size) return entries;
  const folded = new Map<T, any[]>();
  for (const [a, b] of into) {
    let root = b;
    while (into.has(root)) root = into.get(root)!;
    folded.set(root, [...(folded.get(root) || []), a.item]);
  }
  return entries.filter((e) => !into.has(e)).map((e) => (folded.has(e) ? { ...e, folded: [...(e.folded || []), ...folded.get(e)!] } : e));
}

/** Planned and cancelled agenda rows are not evidence of a decision. */
export function agendaTimelineLabel(
  meeting: { status?: string | null; meeting_date?: string | null; has_minutes?: boolean | null },
  today: string,
  hasMotions: boolean,
): string | null {
  const status = meeting.status?.toLowerCase();
  if (status === "cancelled") return "Cancelled";
  if (status === "planned") {
    return meeting.meeting_date && meeting.meeting_date >= today ? "Upcoming" : "On the agenda";
  }
  if (status === "occurred" && !meeting.has_minutes && !hasMotions) return "On the agenda";
  return null;
}
