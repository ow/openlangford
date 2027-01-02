/** Shared by the admin review bar (browser) and the page review and check services (server). */
import type { AgentChange } from "./fix-changes";
export type PageReviewStatus = "reviewed" | "needs_work" | "fixing" | "fixed";
export type FlagProblem = "unclear_why" | "generic_text" | "different_story" | "duplicate" | "wrong_detail" | "unsupported" | "editor_issue" | "page_issue";
export type FlagVerdict = "agree" | "disagree";
/** What researching a flagged statement in all of the City's records found (services/record-research.server.ts). */
export type FlagResearch = { verdict: "supported" | "contradicted" | "not_found"; explanation: string; quote: string | null; ref: string | null; verified?: boolean;
  /** Every record an investigation finding rests on, oldest first, each openable as evidence. */
  sources?: InvestigationSource[] };
/** One passage the investigator read and quoted, with the date of the meeting or record it comes from. */
export type InvestigationSource = { date: string; ref: string; quote: string };
export type InvestigationFindingKind = "missing_outcome" | "stale_status" | "superseded_detail" | "contradicted_detail"
  | "different_subject" | "unsourced_detail" | "records_disagree" | "presentation";
export type PageFlag = {
  key: string | null; problem: FlagProblem; reason: string; excerpt: string; verdict: FlagVerdict | null;
  /** Set when the entry was removed (by staff or the fix agent): an agreed flag is then resolved. */
  fixed?: boolean;
  /** Staff accepted the remaining work without claiming that it was fixed or teaching a verdict. */
  setAside?: boolean;
  /** Staff's instruction to the fix agent about this entry ("move it to the 2022 budget topic"). */
  note?: string | null;
  /** The check's proposed fix, which a thumbs-up approves ("Rewrite the status to say…"). */
  fix?: string | null;
  /** For a statement checked against the records: the research behind the flag, so the fix agent needn't redo it. `reason` stays the display text. */
  research?: FlagResearch;
  /** A verified plan whose topic summary work ran out of time; resume only if its approval is unchanged. */
  pendingPropertySummary?: { matter: number; instruction: string; approval: string };
  /** Raised by the independent investigation of the City's records, not by reading the page. Its evidence is checked
   * again at Fix, a quick check can neither raise nor resolve it, and rating it teaches no later check. */
  source?: "investigation";
  /** What kind of problem the investigation found, for its label. */
  finding?: InvestigationFindingKind;
  /** For a "missing decision" finding: the exact timeline entry a thumbs-up approves, read from the cited record when
   * the finding was made. Fix writes this entry and no other. */
  step?: { item: number; date: string | null; label: string; title: string; quote: string | null;
    /** What in the records shows the decision is this item's, for the editor (the item's motion in the quoted minutes, say). */
    proof?: string };
  /** Why that finding has no entry Fix can add (the quoted minutes cover the votes of two agenda items, say). */
  noStep?: string;
  /** The fix agent's check of its own fix, in the same request: whether the new text holds against the records. */
  recheck?: { holds: boolean; at: string; /** True when the new text was read against the records; false for a removal or move, which shows on the page. */ checked: boolean; reason?: string };
};

/** A flag still needs attention until it's rated 👎 (fine) or rated 👍 and fixed. Reviewed waits for none. */
export function unresolvedFlags(flags: PageFlag[] | null | undefined) {
  return (flags || []).filter((f) => !f.setAside && (f.verdict === null || (f.verdict === "agree" && !f.fixed)));
}
/** A handled flag is not necessarily fixed or verified. Keep those distinctions in every staff view. */
export function handledFlagsLabel(flags: PageFlag[]): string {
  const applied = flags.filter(f => f.fixed && f.recheck && !f.recheck.holds).length;
  const aside = flags.filter(f => f.setAside).length;
  if (applied && !aside) return applied === 1 && flags.length === 1 ? "Applied · not fully verified" : `${applied} applied · not fully verified`;
  if (aside && !applied) return aside === 1 && flags.length === 1 ? "Flag set aside · not fixed" : `${aside} set aside · not fixed`;
  if (applied && aside) return `${applied} applied, not fully verified · ${aside} set aside`;
  return flags.length === 1 ? "1 flag resolved" : `All ${flags.length} flags resolved`;
}
export function hasUnverifiedHandledFlags(flags: PageFlag[]) {
  return flags.some(f => f.setAside || (f.fixed && f.recheck && !f.recheck.holds));
}
/** The fix agent's flags written back after its run, keeping what staff did to them while it ran: a rating, a note,
 * or marking one handled. (2026-11-06: "Yes to all" was still saving when Fix was pressed, and the agent's write-back
 * put three 👍s back to unrated, so the next Fix had nothing to do.) A list of a different length belongs to a new
 * check that replaced the agent's: it wins untouched. */
export function keepStaffRatings(current: PageFlag[] | null | undefined, mine: PageFlag[]): PageFlag[] {
  const now = current || [];
  if (now.length !== mine.length) return now;
  return mine.map((f, i) => ({
    ...f, verdict: now[i].verdict, fixed: !!(f.fixed || now[i].fixed), ...(now[i].setAside ? { setAside: true } : {}), ...("note" in now[i] ? { note: now[i].note } : {}),
  }));
}
export type PageReview = {
  path: string;
  kind: string;
  title: string | null;
  status: PageReviewStatus | null;
  note: string | null;
  reviewed_at: string | null;
  ai_flags: PageFlag[] | null;
  ai_page_issue: string | null;
  ai_summary: string | null;
  ai_entries: number | null;
  ai_checked_at: string | null;
  agent_note: string | null;
  agent_at: string | null;
  /** What the last fix did, slot by slot, drawn on the page for staff (lib/fix-changes.ts). */
  agent_changes?: AgentChange[] | null;
  /** The independent investigation that follows a topic's check: what it looked into, established and left open. */
  ai_investigation?: InvestigationReport | null;
  /** Staff's own note on the page, for whoever reviews it next; never public. */
  internal_note?: string | null;
  internal_note_at?: string | null;
};

/** "queued" until the worker saves a result. "stale": the page changed while it ran, so nothing was added to the flags.
 * "incomplete": it finished with work left undone; what it did prove is still flagged. */
export type InvestigationStatus = "queued" | "complete" | "incomplete" | "failed" | "stale";
/** Stored on page_reviews.ai_investigation by the Studio worker (pipeline/ai/page_check.py). */
export type InvestigationReport = {
  version: 1;
  status: InvestigationStatus;
  /** The check this investigation follows. A newer check replaces it. */
  job: number;
  /** Fingerprint of the page text that was investigated. */
  digest: string;
  queued_at: string;
  finished_at?: string;
  /** Flags it added to this review's list. */
  added?: number;
  counts?: { searches: number; reads: number; turns: number; seconds: number };
  /** The lookups the investigator chose, in order, in plain words. */
  searched?: string[];
  /** The dated steps it established from the records, each with the passage that proves it. */
  timeline?: (InvestigationSource & { what: string; outcome: string })[];
  leads?: { what: string; status: "open" | "followed" | "dead end" }[];
  /** Why it is not complete, in plain words. */
  gaps?: string[];
  findings?: { kind: InvestigationFindingKind; key: string | null; detail: string; suggestion: string; sources: InvestigationSource[]; flagged: boolean;
    /** Why it is not proposed for this page: the decision is on another topic's bylaw or file. Never a flag. */
    elsewhere?: string;
    /** Why nothing is proposed: the page already shows this decision and says nothing that it changes. Never a flag. */
    shown?: string;
    /** Why a step the records prove is reported and not proposed: there is no entry Fix could add for it (no agenda
     * item records it), or no finding proposes it. A source-backed observation for an editor. Never a flag. */
    observed?: string }[];
  /** Entries (null: the page as a whole) whose statements it found stated in the records, with up to three of them. */
  confirmed?: { key: string | null; sources: InvestigationSource[] }[];
};
/** What the bar shows: the stored status, or the live state of a queued job. */
export type InvestigationState = InvestigationStatus | "running";
export const INVESTIGATION_FINDING_LABELS: Record<InvestigationFindingKind, string> = {
  missing_outcome: "Missing decision", stale_status: "Status out of date", superseded_detail: "Superseded detail",
  contradicted_detail: "Contradicted by the record", different_subject: "Different subject",
  unsourced_detail: "No source found", records_disagree: "Records disagree", presentation: "Grouping or order",
};
/** An investigation that cannot vouch for the page: still waiting or running, failed, overtaken by an edit, or
 * stopped before it had followed every lead. */
export function investigationUnfinished(review?: Pick<PageReview, "ai_investigation"> | null) {
  const status = review?.ai_investigation?.status;
  return status === "queued" || status === "failed" || status === "stale" || status === "incomplete";
}

type CoverageReview = Pick<PageReview, "ai_checked_at" | "ai_page_issue"> & Partial<Pick<PageReview, "kind" | "ai_investigation">>;
/** Only the property verifier emits these prefixes. An older "Coverage incomplete"
 * count alone cannot tell us whether a follow-up actually ran. */
export function propertyFinding(review?: CoverageReview | null) {
  if (review?.kind !== "properties" || !review.ai_checked_at || !review.ai_page_issue) return null;
  const notes = /^Coverage notes \(([1-9]\d*)\): /.exec(review.ai_page_issue);
  if (notes) return {
    kind: "notes" as const, label: `Checked · ${notes[1]} ${notes[1] === "1" ? "note" : "notes"}`,
    detail: review.ai_page_issue.slice(notes[0].length),
  };
  const conflict = "Coverage conflict: ";
  return review.ai_page_issue.startsWith(conflict)
    ? { kind: "conflict" as const, label: "Review", detail: review.ai_page_issue.slice(conflict.length) } : null;
}

/** A quick check reports scope and known gaps, never a claim of complete verification. */
export type ReviewCoverageState = "checked" | "review" | "incomplete" | "unverified" | "verified";
export function coverageState(review?: CoverageReview | null): ReviewCoverageState {
  if (!review?.ai_checked_at) return "unverified";
  const finding = propertyFinding(review);
  if (finding) return finding.kind === "conflict" ? "review" : "checked";
  if (review.ai_page_issue?.startsWith("Coverage verified:")) return "verified";
  if (review.ai_page_issue?.startsWith("Coverage incomplete:")) return "incomplete";
  if (/^Couldn[’']t verify/i.test(review.ai_page_issue || "")) return "unverified";
  // Meeting checks stored before 2027 carry the note without the prefix. A note that says statements remain
  // unverified, or that a record couldn't be read, is an incomplete check whatever it starts with.
  if (/\bremains? unverified\b|^Not every record could be read\b/.test(review.ai_page_issue || "")) return "incomplete";
  // Legacy results were quick checks too, but didn't record the scope.
  return "checked";
}
export const COVERAGE_LABELS: Record<ReviewCoverageState, string> = {
  checked: "Checked", review: "Review", verified: "Verified", incomplete: "Incomplete", unverified: "Unverified",
};
export function coverageScope(review: Pick<PageReview, "ai_checked_at" | "ai_page_issue">) {
  const issue = review.ai_page_issue || "";
  const scope = issue.replace(/^Coverage (?:checked|verified|incomplete):\s*/, "");
  if (scope !== issue) return scope.charAt(0).toUpperCase() + scope.slice(1);
  if (coverageState(review) === "checked") return "Quick check · detailed scope not recorded.";
  return issue || null;
}
export const coverageToken = (review?: Pick<PageReview, "ai_checked_at"> | null) => review?.ai_checked_at ?? "unchecked";
/** Marking a topic Reviewed needs an explicit acknowledgement when its check established nothing, or when the
 * investigation that follows the check has no result yet. */
export function coverageAcknowledged(path: string, review: PageReview | null | undefined, token?: string | null) {
  return !path.startsWith("/matters/") || (coverageState(review) !== "unverified" && !investigationUnfinished(review)) || token === coverageToken(review);
}
export function recordEvidenceHref(path: string, research: Pick<FlagResearch, "ref">) {
  return research.ref && /^(?:section|motion|item|bylaw|source):[1-9]\d*$|^report:[1-9]\d*:[0-9]+$|^transcript:[1-9]\d*:[0-9]+(?:\.[0-9]+)?$/.test(research.ref)
    ? "/admin/reviews/evidence?" + new URLSearchParams({ path, ref: research.ref }).toString() : null;
}
/** What a check looks for, shown in the review bar so a clean result says what was ruled out. */
export const FLAG_PROBLEM_LABELS: Record<FlagProblem, string> = {
  unclear_why: "Unclear why it's here",
  generic_text: "Generic text",
  different_story: "Different story",
  duplicate: "Duplicate",
  wrong_detail: "Contradicts the page",
  unsupported: "Not backed by the record",
  editor_issue: "Your issue",
  page_issue: "Whole page",
};

/** "Nov 1, 6:09 PM" from a stored timestamp. */
export function reviewTime(iso: string | null | undefined) {
  if (!iso) return "";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

/** Pages the review tool leaves out: bylaws are imported as published, councillor pages aren't reviewed here,
 * documents are the City's own files, and other pages (home, lists, about) have nothing to check against records. */
export const UNREVIEWED_SECTIONS = ["bylaws", "people", "documents", "pages", "recordings"] as const;

/** Only a single record's page: a topic, meeting, property, participant or election (not a list or a document). */
const REVIEWABLE_PAGE = /^\/(matters|meetings|properties|participants|elections)\/(?!closed$)[^/]+\/?$/;

export function isReviewable(path: string) {
  return REVIEWABLE_PAGE.test(path);
}

/** Disagreements with the check it takes before a problem type is worth a rule, or its rule worth another look. */
export const DRAFT_AFTER = 5, RECONSIDER_AFTER = 3;

/** The most pages one "Pre-check" queues. */
export const PRECHECK_MAX = 50;

/**
 * How the agent's note names an entry: by the date the page shows for it ("the June 21, 2010 entry"), read from
 * its flag's excerpt, since entry keys are database words. "this page" for a whole-page flag.
 */
export function entryLabel(key: string | null | undefined, flags: Pick<PageFlag, "key" | "excerpt">[]): string {
  if (!key) return "this page";
  const excerpt = flags.find((f) => f.key === key)?.excerpt ?? "";
  const date = excerpt.match(/^\s*([A-Z][a-z]+\.? \d{1,2}, \d{4})/)?.[1];
  if (date) return `the ${date} entry`;
  if (key.startsWith("item-")) {
    // A meeting item's excerpt starts "1.1 · 902 Walfred Rd Rezoning · …" (or "Summary of item 4536: …").
    const title = excerpt.match(/^\s*[\w.()]+ · ([^·]{3,}?) ·/)?.[1]?.trim();
    if (!title) return "the item";
    const short = title.length > 60 ? `${title.slice(0, 60).replace(/\s+\S*$/, "")}…` : title;
    return `the "${short}" item`;
  }
  return key.startsWith("related-") ? "the related topic" : "the entry";
}
