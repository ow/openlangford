import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate, useRevalidator } from "react-router";
import { useJsonFetcher } from "../../lib/use-json-fetcher";
import { INTERNAL_NOTE_CHANGED, OPEN_INTERNAL_NOTE } from "./internal-note-banner";
import { TopicEditDialog } from "./topic-edit-dialog";
import { SourceCard } from "./source-card";
import type { Source } from "../../lib/sources";
import { Tip } from "../ui/tooltip";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { ArrowRight, Check, CheckCheck, Clock3, Ellipsis, ListChecks, Eye, EyeOff, Flag, Loader2, Newspaper, Pencil, RefreshCw, Sparkles, StickyNote, ThumbsDown, ThumbsUp, Undo2, Wrench, X } from "lucide-react";
import { COVERAGE_LABELS, propertyFinding, coverageState, coverageScope, coverageAcknowledged, coverageToken, handledFlagsLabel, hasUnverifiedHandledFlags, investigationUnfinished, recordEvidenceHref, FLAG_PROBLEM_LABELS, INVESTIGATION_FINDING_LABELS, reviewTime, unresolvedFlags, type InvestigationState, type PageFlag, type PageReview } from "../../lib/page-review-types";
import { InvestigationBeside, InvestigationEvidence, InvestigationPanel, ProposedEntry } from "./investigation-panel";
import { cn } from "../../lib/utils";
import { FixChanges } from "./fix-changes";
import { changesSummary } from "../../lib/fix-changes";

type Suggestion = {
  table: string; id: number; kind: "mention" | "related" | "report"; date: string | null; title: string; quote: string | null;
  href: string | null; reason: string | null; score: number | null; foundIn: "item" | "document" | "spoken" | "report" | "topic" | "similar" | null; agreed?: boolean;
  topic?: { id: number; slug: string; title: string } | null;
};
/** Below this, the linking model's own estimate says the entry probably isn't this topic's: shown folded away. */
const UNLIKELY = 0.1;
const FOUND_IN = { item: "In the item's text", document: "In a document attached to the item", spoken: "Said at the meeting", report: "In the annual report", topic: "Shares a name with this topic", similar: "Similar in meaning (doesn't name this topic)" };
type FindJob = { status: string; requested_at: string; finished_at: string | null; suggested: number | null };
type Links = { suggestions: Suggestion[]; findJob: FindJob | null; edited?: { locked: string[]; newEntries: number; photos?: number; what?: string }; sources?: Source[] } | null;
type Loaded = { investigation?: InvestigationState | null; checkStatus?: string | null; checkWait?: "lead" | "edit" | null; checkFailure?: string | null; path: string | null; review: PageReview | null; links: Links; hidden?: boolean };
type Saved = { investigation?: InvestigationState | null; path?: string; checkStatus?: string; checkQueueError?: boolean; ok?: true; review?: PageReview | null; links?: Links; hidden?: boolean; message?: string | null; error?: string };

/** A completed search without proof is a reference note, not a new task. */
function notesOnly(result: Saved | Loaded) {
  return propertyFinding(result.review)?.kind === "notes" && !result.review?.status &&
    !unresolvedFlags(result.review?.ai_flags).length && !result.links?.suggestions?.length;
}

/** Entries found for this topic can be removed here; items filed under the topic itself can't. */
const removable = (key: string | null) => !!key && /^(mention|background|report)-\d+$/.test(key);


/** Outline the flagged timeline entries while the panel is open. */
/** Outlines on the page: open flags in red (agreed) or amber, and, after the agent's fix (`changed`), what it changed in
 * green: each fixed entry, and the summary and "where it stands" when a whole-page problem was fixed. */
function useHighlights(flags: PageFlag[], on: boolean, changed = false) {
  useEffect(() => {
    if (!on && !changed) return;
    const marked: HTMLElement[] = [];
    const mark = (el: HTMLElement | null | undefined, color: string, title: string) => {
      if (!el) return;
      el.style.outline = `2px solid ${color}`;
      el.style.outlineOffset = "2px";
      el.title = title;
      marked.push(el);
    };
    const green = "rgb(5 150 105)";
    flags.forEach((flag) => {
      const card = flag.key ? document.getElementById(`timeline-${flag.key}`)?.querySelector<HTMLElement>(":scope > div") : null;
      if (flag.fixed) {
        if (!changed) return;
        if (card) mark(card, green, `Changed by the agent: ${flag.reason}`);
        else if (!flag.key) for (const id of ["topic-summary", "topic-status"]) mark(document.getElementById(id), green, `Changed by the agent: ${flag.reason}`);
        return;
      }
      if (!on || !card || flag.verdict === "disagree" || flag.setAside) return;
      mark(card, flag.verdict === "agree" ? "rgb(220 38 38)" : "rgb(245 158 11)", `${FLAG_PROBLEM_LABELS[flag.problem]}: ${flag.reason}`);
    });
    return () => marked.forEach((el) => { el.style.outline = ""; el.style.outlineOffset = ""; el.title = ""; });
  }, [flags, on, changed]);
}

/** A suggestion's internal key ("suggestion-L37015") reads as "the suggested entry". */
const plainKeys = (text: string) => text.replace(/\b(?:add\s+)?suggestion-[LR]\d+\b/gi, (m) => (m.toLowerCase().startsWith("add") ? "add the suggested entry" : "the suggested entry"));

function readWhat(review: PageReview) {
  const n = review.ai_entries ?? 0;
  return n > 0 ? `${n} ${n === 1 ? "entry" : "entries"} seen` : "Page read";
}

/** Admins and moderators: mark the public page you're on as reviewed or needing work, or have the model read it
 * the way a resident would and flag problems. Rate each flag; ratings calibrate later checks. See /admin/reviews. */
export function PageReviewBar() {
  const { pathname } = useLocation();
  // Plain fetches, not router fetchers: a failed request (a 90 s fix cut off when iOS Safari backgrounds the tab, an
  // expired session, a gateway error) shows in the bar instead of replacing the page with the error boundary.
  const load = useJsonFetcher<Loaded>();
  const save = useJsonFetcher<Saved>();
  const [editing, setEditing] = useState<number | null>(null);
  const [ackPending, setAckPending] = useState<{ token: string; setAside: boolean } | null>(null);
  const [blocked, setBlocked] = useState(false);  // pressed Reviewed with flags still open
  const [stepSlot, setStepSlot] = useState<HTMLElement | null>(null);  // where FixChanges draws its controls in the bar
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const [confirming, setConfirming] = useState<string | null>(null);
  const navigate = useNavigate();
  const finishing = useRef(false);
  const [fixedRun, setFixedRun] = useState(false);  // this page came up as fixed by the agent, to confirm
  const [stayed, setStayed] = useState(false);  // a fix was sent or confirmed here: offer Next instead of moving on
  const [showCheck, setShowCheck] = useState(false);  // unfold the check's details while the agent's report is shown
  const panel = useRef<HTMLDivElement>(null);
  const sentFrom = useRef<string | null>(null);  // the page the last save was sent from
  const [hiding, setHiding] = useState(false);  // the "Hide page" card is open
  const [hideNote, setHideNote] = useState("");
  const [editOpen, setEditOpen] = useState(false);
  const [sourcing, setSourcing] = useState(false);  // the "Sources" card is open
  const [showUnlikely, setShowUnlikely] = useState(false);  // found entries the model itself rates under 10%

  useEffect(() => {
    checkSent.current = false;
    setEditing(null);
    setBlocked(false);
    setAckPending(null);
    setOpen(false);
    setConfirming(null);
    setFixedRun(false);
    setStayed(false);
    setShowCheck(false);
    setHiding(false);
    setHideNote("");
    setEditOpen(false);
    setSourcing(false);
    load.load(`/api/page-review?path=${encodeURIComponent(pathname)}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname]);

  // Done with this page (Reviewed, Needs work, Looks good): on to the next one as soon as it's saved.
  useEffect(() => {
    if (!finishing.current || save.state !== "idle" || !save.data) return;
    finishing.current = false;
    if (save.data.ok) navigate(`/admin/reviews/next?from=${encodeURIComponent(pathname)}`);  // another page of the same kind
  }, [save.state, save.data, navigate, pathname]);

  // A check runs with only the Check button showing it; the panel opens with the results.
  const checkSent = useRef(false);
  useEffect(() => {
    if (!checkSent.current || save.state !== "idle" || !save.data) return;
    checkSent.current = false;
    if (!save.data.checkStatus) setOpen(!notesOnly(save.data));
  }, [save.state, save.data]);

  // Hiding saves the reason as the internal note: the banner shows it straight away.
  useEffect(() => {
    if (save.state === "idle" && save.data?.ok && save.data.hidden) window.dispatchEvent(new Event(INTERNAL_NOTE_CHANGED));
  }, [save.state, save.data]);

  // Open the panel by itself once per page when there's something to act on.
  const autoOpened = useRef<string | null>(null);
  useEffect(() => {
    const r = load.data?.path === pathname ? load.data : null;
    if (!r || autoOpened.current === pathname) return;
    autoOpened.current = pathname;
    if (r.review?.status === "fixed") setFixedRun(true);
    // A page checked but not yet reviewed opens too: with nothing found, the panel says all that's left is Reviewed.
    // A fix whose changes are drawn on the page stays uncovered: the page is what there is to read.
    const onPage = r.review?.status === "fixed" && !!r.review.agent_changes?.length;
    if (!onPage && !notesOnly(r) && (unresolvedFlags(r.review?.ai_flags).length || r.links?.suggestions?.length || r.review?.status === "fixed"
      || (r.review?.ai_checked_at && !r.review.status))) setOpen(true);
  }, [load.data, pathname]);

  const loaded = load.data?.path === pathname ? load.data : null;
  // Show whichever answer is newest: the last button press, or the last refresh (the bar refreshes while the
  // agent fixes or the search runs, and those refreshes must win over the press that started them).
  const [latest, setLatest] = useState<"save" | "load">("load");
  useEffect(() => { if (save.state === "idle" && save.data) setLatest("save"); }, [save.state, save.data]);
  useEffect(() => { if (load.state === "idle" && load.data) setLatest("load"); }, [load.state, load.data]);
  const saved = latest === "save" && save.data && "review" in save.data && save.data.review?.path === pathname ? save.data : undefined;
  const review = saved ? saved.review ?? null : loaded?.review ?? null;
  const links: Links = saved && saved.links !== undefined ? saved.links ?? null : loaded?.links ?? null;
  const hidden = !!(saved && saved.hidden !== undefined ? saved.hidden : loaded?.hidden);
  const edited = links?.edited;
  const suggestions = links?.suggestions || [];
  const searching = links?.findJob?.status === "queued" || links?.findJob?.status === "running";
  // Ratings are sent on their own (not through the router, which would reload the whole page after each one): they
  // show the moment they're pressed, and a failed save puts the stored rating back. A rating holds for the check it
  // was given on: a new check replaces the list, and a 👍 left on its position would show on a different flag the
  // server never got a rating for (2026-11-03: two such flags looked agreed, so Fix kept sending nothing to do).
  const [ratings, setRatings] = useState<Record<string, "agree" | "disagree" | null>>({});
  const ratingQueue = useRef<Promise<unknown>>(Promise.resolve());
  // Ratings still on their way to the server: Fix waits for them, or the agent would start with the old ratings
  // (2026-11-06: "Yes to all" had saved one of four when Fix was pressed).
  const [savingRatings, setSavingRatings] = useState(0);
  // The All row while it saves: which button was pressed and how far along (found entries go one request each, so
  // a dozen of them take a while and the row says so instead of looking dead).
  const [deciding, setDeciding] = useState<{ verdict: "agree" | "disagree"; done: number; total: number } | null>(null);
  const tracked = <T,>(p: Promise<T>) => { setSavingRatings((n) => n + 1); return p.finally(() => setSavingRatings((n) => n - 1)); };
  useEffect(() => setRatings({}), [pathname]);
  const slot = (index: number) => `${review?.ai_checked_at ?? ""}#${index}`;
  const flags = (review?.ai_flags || []).map((f, i) => (slot(i) in ratings ? { ...f, verdict: ratings[slot(i)] } : f));
  const open_ = unresolvedFlags(flags).length;
  // What Fix will do: flags rated 👍 and not fixed yet, plus found entries rated 👍 (added by the agent on Fix).
  const agreedFlags = flags.filter((f) => f.verdict === "agree" && !f.fixed && !f.setAside).length;
  const agreedFound = suggestions.filter((x) => x.agreed).length;
  const agreed = agreedFlags + agreedFound;
  const agreedWhat = agreedFound ? ` (${agreedFlags} ${agreedFlags === 1 ? "flag" : "flags"}, ${agreedFound} found ${agreedFound === 1 ? "entry" : "entries"})` : "";
  // After a fix the page shows each change where it sits (FixChanges); without that record, the old green outline.
  const fixChanges = (review?.status === "fixed" || review?.status === "needs_work") && review.agent_changes?.length ? review.agent_changes : null;
  useHighlights(flags, open, !review?.agent_changes?.length && (review?.status === "fixed" || (stayed && review?.status === "reviewed")));
  // Fix keeps its request open until the agent is done, so a pending Fix counts as the agent working.
  // The save request can outlive the page it was sent from (Fix waits for the agent, and you may move on): only a
  // request for this page counts as this page's.
  const savingHere = save.state !== "idle" && save.formData?.get("path") === pathname;
  const savedHere = save.state === "idle" && sentFrom.current === pathname;
  const fixing = review?.status === "fixing" || (savingHere && save.formData?.get("intent") === "needs_work");
  const agentMode = fixing || review?.status === "fixed";
  // Fix pressed (or the agent finished): show its report from the top.
  useEffect(() => {
    if (agentMode) { setShowCheck(false); panel.current?.scrollTo({ top: 0, behavior: "smooth" }); }
  }, [agentMode]);
  // When the agent finishes while you're on the page, reload the page's own content so its edits show (outlined).
  const revalidator = useRevalidator();
  // A router fetcher used to reload the page's data after every save; the plain fetch has to ask for it, so an
  // accepted entry, a hidden page or a rewritten summary shows without a manual reload.
  useEffect(() => { if (save.state === "idle" && save.data?.ok) revalidator.revalidate(); }, [save.state, save.data]);  // eslint-disable-line react-hooks/exhaustive-deps
  const lastStatus = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (lastStatus.current === "fixing" && review?.status && review.status !== "fixing") { revalidator.revalidate(); setOpen(!review.agent_changes?.length); }
    lastStatus.current = review?.status;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [review?.status]);
  const checkStatus = latest === "save" && save.data?.path === pathname && save.data.checkStatus
    ? save.data.checkStatus : loaded?.checkStatus;
  const inQueue = checkStatus === "queued" || checkStatus === "running";
  const failedCheck = checkStatus === "failed" || checkStatus === "cancelled";
  const watchedPath = useRef<string | null>(null);
  useEffect(() => {
    if (watchedPath.current === pathname && checkStatus === "succeeded") setOpen(!loaded || !notesOnly(loaded));
    watchedPath.current = inQueue ? pathname : null;
  }, [pathname, inQueue, checkStatus, loaded]);
  const waiting = fixing || searching || inQueue;
  // The investigation that follows a topic's check: the stored report, and whether its job is waiting or running.
  const report = review?.ai_investigation ?? null;
  const investigation = report ? (saved && saved.investigation !== undefined ? saved.investigation : loaded?.investigation) ?? report.status : null;
  const investigating = investigation === "queued" || investigation === "running";
  // It runs for minutes, not seconds: ask less often than for a check or a fix.
  useEffect(() => {
    if (!waiting && !investigating) return;
    const timer = setInterval(() => load.load(`/api/page-review?path=${encodeURIComponent(pathname)}`), waiting ? 3000 : 15000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waiting, investigating, pathname]);
  // It finished while you were on the page: show what it found.
  const wasInvestigating = useRef<string | null>(null);
  useEffect(() => {
    if (wasInvestigating.current === pathname && !investigating && report) setOpen(true);
    wasInvestigating.current = investigating ? pathname : null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [investigating, pathname]);
  if (!loaded?.path) return null;

  const pending = savingHere ? save.formData?.get("intent") : undefined;
  const checking = pending === "check" || inQueue;
  const checkReport = !!review?.agent_note && (review.status === "fixed" || review.status === "needs_work");
  const queueLabel = checkStatus === "running" ? "Checking…" : !inQueue ? "Queueing…" :
    loaded?.checkWait === "lead" ? "Waiting for lead" : loaded?.checkWait === "edit" ? "Waiting for edit" : "Queued";
  const busy = savingHere;
  const submit = (intent: string, extra: Record<string, string> = {}) => {
    // Plain "Reviewed" moves on to the next page. Sending fixes to the agent, or confirming its fixes, stays here so
    // the edits can be seen; the Next button moves on from there.
    const confirmingFix = intent === "reviewed" && (fixedRun || review?.status === "fixed");
    finishing.current = intent === "reviewed" && !confirmingFix;
    if (intent === "needs_work" || confirmingFix) setStayed(true);
    sentFrom.current = pathname;
    save.submit({ intent, path: pathname, title: document.title, ...extra }, { method: "post", action: "/api/page-review" });
    if (intent === "check") { checkSent.current = true; setOpen(false); }
    setEditing(null);
  };
  // One rating, sent on its own; the returned promise settles when it's saved (or rolled back).
  const sendRating = (index: number, verdict: "agree" | "disagree" | null) => {
    // Queued: each save rewrites the page's list of flags, so two at once could overwrite each other.
    const at = slot(index);
    const next = ratingQueue.current.then(() => sendOne(index, verdict, at));
    ratingQueue.current = next;
    return tracked(next);
  };
  const sendOne = (index: number, verdict: "agree" | "disagree" | null, at: string) => {
    const body = new FormData();
    Object.entries({ intent: "rate", path: pathname, title: document.title, index: String(index), verdict: verdict ?? "none" })
      .forEach(([k, v]) => body.set(k, v));
    return fetch("/api/page-review", { method: "POST", body, headers: { Accept: "application/json" } })
      .then((res) => { if (!res.ok) throw new Error(String(res.status)); })
      .catch(() => setRatings((r) => { const next = { ...r }; delete next[at]; return next; }));
  };
  const rate = (index: number, verdict: "agree" | "disagree" | null) => {
    setRatings((r) => ({ ...r, [slot(index)]: verdict }));
    sendRating(index, verdict).then(() => load.load(`/api/page-review?path=${encodeURIComponent(pathname)}`));
  };
  // The "All" row: every undecided flag and found entry at once (already-decided ones are left alone).
  const undecidedFlags = flags.map((f, i) => ({ f, i })).filter(({ f }) => f.verdict === null && !f.fixed && f.problem !== "editor_issue");
  const undecidedFound = suggestions.filter((x) => !x.agreed);
  const unrated = undecidedFlags.length + undecidedFound.length;  // still waiting for a 👍 or 👎
  const decideAll = (verdict: "agree" | "disagree") => tracked((async () => {
    // Shown at once and saved in one request (rate_all), after any single rating still on its way; a failed save puts
    // the stored ratings back.
    const slots = undecidedFlags.map(({ i }) => slot(i));
    setDeciding({ verdict, done: 0, total: (slots.length ? 1 : 0) + undecidedFound.length });
    setRatings((r) => ({ ...r, ...Object.fromEntries(slots.map((s) => [s, verdict])) }));
    if (slots.length) {
      const body = new FormData();
      Object.entries({ intent: "rate_all", path: pathname, title: document.title, verdict }).forEach(([k, v]) => body.set(k, v));
      const next = ratingQueue.current.then(() => fetch("/api/page-review", { method: "POST", body, headers: { Accept: "application/json" } })
        .then((res) => { if (!res.ok) throw new Error(String(res.status)); })
        .catch(() => setRatings((r) => { const next = { ...r }; for (const s of slots) delete next[s]; return next; })));
      ratingQueue.current = next;
      await next;
      setDeciding((d) => d && { ...d, done: d.done + 1 });
    }
    for (const x of undecidedFound) {
      const body = new FormData();
      Object.entries({ intent: verdict === "agree" ? "accept" : "reject", path: pathname, title: document.title, table: x.table, id: String(x.id), agree: "1" })
        .forEach(([k, v]) => body.set(k, v));
      await fetch("/api/page-review", { method: "POST", body, headers: { Accept: "application/json" } }).catch(() => null);
      setDeciding((d) => d && { ...d, done: d.done + 1 });
    }
    await load.load(`/api/page-review?path=${encodeURIComponent(pathname)}`);
    setDeciding(null);
  })().finally(() => setDeciding(null)));
  // With a fix's changes on the page, the bar also steps through them (FixChanges draws those controls into
  // stepSlot): the check's label gives way to a checkmark and the icons sit closer, so it stays one short bar.
  const stepping = fixChanges && !fixing ? fixChanges : null;
  const tool = cn("grid h-11 shrink-0 place-items-center rounded-full transition-colors hover:bg-zinc-100 active:bg-zinc-200", stepping ? "w-8" : "w-10");
  const count = open_ + suggestions.length;
  const canExpand = !failedCheck && !!(review?.ai_checked_at || suggestions.length || review?.agent_note || fixing || review?.status === "fixed");
  const issueLabel = agreed ? `Fix ${agreed}` : review?.status !== "needs_work" ? "Needs work" : review.note ? "Fix again" : "Add issue";
  const coverage = coverageState(review);
  const finding = propertyFinding(review);
  const matter = pathname.startsWith("/matters/");
  const scope = matter && review?.ai_checked_at ? coverageScope(review) : null;
  // An investigation without a full result is never shown as a clean page.
  const unsettled = investigation === "incomplete" || investigation === "failed" || investigation === "stale";
  const noFlagsHeading = finding?.kind === "conflict" ? "Conflicting records" : finding?.label ??
    (investigating ? "No flags so far · still investigating"
      : investigation === "incomplete" ? "No flags · investigation incomplete" : unsettled ? "No flags · investigation did not finish"
      : coverage === "verified" ? "Verified with coverage" : coverage === "incomplete" ? "No flags · incomplete coverage"
      : coverage === "unverified" ? "Unverified" : "No problems flagged");
  const checkLabel = failedCheck ? "Retry" : fixing ? "Fixing…" : review?.status === "fixed" ? "Confirm"
    : count ? "Review" : searching ? "Finding…" : investigating ? "Investigating…"
    : review?.ai_checked_at ? (unsettled ? COVERAGE_LABELS.incomplete : finding?.label ?? COVERAGE_LABELS[coverage]) : "Check";
  const checkHint = failedCheck ? "Retry the last check" : count ? `${open_} open flags · ${suggestions.length} possible missing entries${investigating ? " · still investigating" : ""}`
    : canExpand ? "Show review details" : "Check this page";
  const markReviewed = (setAside = false) => {
    if (open_ > 0 && !setAside) { setBlocked(true); setOpen(true); return; }
    setBlocked(false);
    if (!coverageAcknowledged(pathname, review)) {
      setAckPending({ token: coverageToken(review), setAside });
      setOpen(true);
      return;
    }
    submit("reviewed", setAside ? { set_aside: "1" } : {});
  };
  const spinner = (intent: string) => pending === intent ? <Loader2 className="mr-1 inline h-3.5 w-3.5 animate-spin align-[-2px]" /> : null;

  return (
    <>
    {stepping && <FixChanges changes={stepping} path={pathname} slot={stepSlot} hidden={open} />}
    <div className="fixed bottom-[max(1rem,env(safe-area-inset-bottom))] left-3 right-3 z-40 flex flex-col items-start gap-2 sm:right-auto print:hidden" aria-label="Page review (staff)">
      {open && checking && checkReport && (
        <div className="max-h-[60vh] w-full overflow-y-auto rounded-2xl border border-zinc-200 bg-surface p-4 text-sm shadow-lg sm:w-[26rem]" aria-label="Fix report">
          <div className="mb-3 flex items-start justify-between gap-2">
            <div>
              <div className="font-semibold text-zinc-900">Fix report</div>
              <p className="text-xs text-zinc-500">A fresh check is pending. Review the changes now; confirm when the new check finishes.</p>
            </div>
            <Tip label="Close"><button type="button" onClick={() => setOpen(false)} aria-label="Close" className="-mr-2 -mt-2 grid size-10 shrink-0 place-items-center rounded-full text-zinc-500 hover:bg-zinc-100"><X className="h-4 w-4" /></button></Tip>
          </div>
          <div className={cn("rounded-lg px-2.5 py-2", review?.status === "needs_work" ? "bg-amber-50" : "bg-brand-50")}>
            <div className="mb-1 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-zinc-700">
              <Wrench className="h-3.5 w-3.5" />
              {review?.status === "fixed" ? "The agent fixed this page" : "The agent couldn't fix every issue"} · {reviewTime(review?.agent_at ?? null)}
            </div>
            {fixChanges ? (
              <>
                <p className="text-zinc-800">{changesSummary(fixChanges)}. Each one is marked on the page.</p>
                <details className="mt-1 text-xs text-zinc-600">
                  <summary className="cursor-pointer font-medium">Full report</summary>
                  <p className="mt-1 whitespace-pre-line">{review?.agent_note}</p>
                </details>
              </>
            ) : <p className="whitespace-pre-line text-zinc-800">{review?.agent_note}</p>}
          </div>
        </div>
      )}
      {open && !checking && (review?.ai_checked_at || links || review?.agent_note || editing === -1 || ackPending) && (
        <div ref={panel} className="max-h-[60vh] w-full overflow-y-auto rounded-2xl border border-zinc-200 bg-surface p-4 text-sm shadow-lg sm:w-[26rem]">
          <div className="mb-3 flex items-start justify-between gap-2">
            <div>
              <div className="font-semibold text-zinc-900">
                {!review?.ai_checked_at ? "Not checked yet" : !flags.length ? noFlagsHeading
                  : open_ ? `${open_} of ${flags.length} ${flags.length === 1 ? "flag" : "flags"} still open` : handledFlagsLabel(flags)}
              </div>
              {review?.ai_checked_at && (
                <p className="text-xs text-zinc-500">{matter && review.ai_page_issue?.startsWith("Coverage checked:") ? null : <>{matter ? readWhat(review) : readWhat(review).replace("seen", "checked").replace("Page read", "Page checked")} · </>}{reviewTime(review.ai_checked_at)}</p>
              )}
            </div>
            <Tip label={"Close"}>
              <button type="button" onClick={() => setOpen(false)} aria-label="Close" className="-mr-2 -mt-2 grid size-10 shrink-0 place-items-center rounded-full text-zinc-500 hover:bg-zinc-100"><X className="h-4 w-4" /></button>
            </Tip>
          </div>
            <>
              {ackPending && (
                <div className="mb-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-amber-950">
                  <p className="font-semibold">{!investigationUnfinished(review) ? "Topic is unverified" : investigation === "incomplete" ? "The investigation did not finish" : "The investigation has no result"}</p>
                  <p className="mt-1 text-xs">{investigationUnfinished(review)
                    ? (investigating ? "The investigation of the City's records is still running and may yet add flags. "
                      : investigation === "incomplete" ? "The investigation of the City's records stopped before it had followed every lead, so it may have missed a later decision or a conflict. "
                      : "The investigation of the City's records did not produce a result for this page. ")
                      + "Mark Reviewed only if you are satisfied with the topic yourself."
                    : "The check did not establish support from source records. Mark Reviewed only if you are satisfied with the topic yourself."}</p>
                  <div className="mt-3 flex flex-wrap gap-2">
                    <button type="button" disabled={busy || ackPending.token !== coverageToken(review)}
                      onClick={() => { submit("reviewed", { coverage_ack: ackPending.token, ...(ackPending.setAside ? { set_aside: "1" } : {}) }); setAckPending(null); }}
                      className="rounded-lg bg-amber-800 px-3 py-2 text-xs font-medium text-white disabled:opacity-50">Acknowledge and mark Reviewed</button>
                    <button type="button" onClick={() => setAckPending(null)} className="rounded-lg px-2 text-xs font-medium">Cancel</button>
                  </div>
                </div>
              )}
              {blocked && open_ > 0 && (
                <p className="mb-3 rounded-lg bg-amber-50 px-2.5 py-2 text-sm text-amber-900">
                  Rate or fix the {open_} open {open_ === 1 ? "flag" : "flags"} below first, then mark the page Reviewed.
                </p>
              )}
              {!!edited?.photos && (
                <div className="mb-3 flex items-center justify-between gap-2 rounded-lg bg-zinc-100 px-2.5 py-2 text-xs text-zinc-700">
                  <span>No feature photo yet: {edited.photos} report {edited.photos === 1 ? "picture" : "pictures"} to choose from.</span>
                  <button type="button" onClick={() => setEditOpen(true)} className="font-medium text-brand-700 hover:underline">Choose one</button>
                </div>
              )}
              {hidden && (
                <div className="mb-3 flex items-center justify-between gap-2 rounded-lg bg-zinc-100 px-2.5 py-2 text-xs text-zinc-700">
                  <span className="flex items-center gap-1.5"><EyeOff className="h-3.5 w-3.5" />Hidden from the public. Only staff can see this page.</span>
                  <button type="button" disabled={busy} onClick={() => submit("unhide_page")} className="font-medium text-brand-700 hover:underline">Unhide</button>
                </div>
              )}
              {review?.agent_note && (review.status === "fixed" || review.status === "needs_work" || review.status === "fixing") && (
                <div className={cn("mb-3 rounded-lg px-2.5 py-2", review.status === "needs_work" ? "bg-amber-50" : "bg-brand-50")}>
                  <div className="mb-1 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-zinc-700">
                    {review.status === "fixing" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Wrench className="h-3.5 w-3.5" />}
                    {{ fixed: "The agent fixed this page", needs_work: "The agent couldn't fix this page", fixing: "The agent is working" }[review.status]} · {reviewTime(review.agent_at)}
                  </div>
                  {fixChanges && review.status !== "fixing" ? (
                    <>
                      <p className="text-zinc-800">{changesSummary(fixChanges)}. Each one is marked on the page.</p>
                      <details className="mt-1 text-xs text-zinc-600">
                        <summary className="cursor-pointer font-medium">Full report</summary>
                        <p className="mt-1 whitespace-pre-line">{review.agent_note}</p>
                      </details>
                    </>
                  ) : <p className="whitespace-pre-line text-zinc-800">{review.agent_note}</p>}
                  {review.status === "fixed" && (
                    <div className="mt-2 flex flex-wrap gap-2 text-xs">
                      {/* Flags or found entries nobody has rated yet must be answered first: then the next step is
                          Still needs work (rate them, or say what's wrong), shown as the main button. */}
                      <button type="button" disabled={busy || unrated > 0} onClick={() => markReviewed(open_ > 0)}
                        title={unrated > 0 ? `Rate the ${unrated} ${unrated === 1 ? "item" : "items"} the check found first (👍 or 👎)`
                          : open_ > 0 ? `The agent couldn't finish ${open_} ${open_ === 1 ? "flag" : "flags"}; they're set aside as handled` : undefined}
                        className={cn("rounded-md px-2.5 py-1 font-medium disabled:cursor-not-allowed",
                          unrated > 0 ? "border border-zinc-200 text-zinc-400" : "bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-60")}>
                        {spinner("reviewed")}{open_ > 0 ? `Looks good, set aside the ${open_} left` : "Looks good"}</button>
                      {/* With something still agreed and unfixed, run the agent again; with nothing, rerunning would do
                          nothing, so ask what's still wrong (that becomes the agent's next job). */}
                      <button type="button" disabled={busy || savingRatings > 0} title={savingRatings > 0 ? "Saving your ratings…" : undefined}
                        onClick={() => (unrated > 0 ? setShowCheck(true) : agreed > 0 ? submit("needs_work") : (setShowCheck(true), setNote(""), setEditing(-1)))}
                        className={cn("rounded-md px-2.5 py-1 font-medium",
                          unrated > 0 ? "bg-amber-600 text-white hover:bg-amber-700" : "text-amber-800 hover:bg-amber-100")}>{spinner("needs_work")}Still needs work</button>
                    </div>
                  )}
                </div>
              )}
              {/* While the agent works, or waits for its fix to be confirmed, its report is what matters: the check's
                  details fold away behind a link. */}
              {agentMode && !showCheck ? (
                <button type="button" onClick={() => setShowCheck(true)} className="flex items-center gap-1.5 text-xs font-medium text-brand-700 hover:underline">
                  Show what the check found
                  {unrated > 0 && (
                    <span className="rounded-full bg-red-600 px-1.5 text-[11px] font-semibold text-white no-underline" title={`${unrated} to rate`}>{unrated} to rate</span>
                  )}
                </button>
              ) : (
                <>
              {(review?.ai_summary || review?.ai_checked_at) && (
                <div className="mb-3 flex items-start gap-2">
                  {review?.ai_summary && <p className="min-w-0 flex-1 leading-relaxed text-zinc-700">{review.ai_summary}</p>}
                  <Tip label={"Add an issue of your own for the agent to fix"}>
                    <button type="button" disabled={busy} onClick={() => { setNote(""); setEditing(-1); }}
                      aria-label="Add an issue of your own for the agent to fix"
                      className="ml-auto shrink-0 rounded-full p-1.5 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700">
                      <Pencil className="h-3.5 w-3.5" />
                    </button>
                  </Tip>
                </div>
              )}
              {editing === -1 && (
                <form className="mb-3" onSubmit={(e) => { e.preventDefault(); if (note.trim()) submit("add_issue", { note }); }}>
                  <textarea autoFocus rows={3} value={note} onChange={(e) => setNote(e.target.value)}
                    placeholder="What should change? e.g. Say whether the 2023 agreement renews or replaces the 2021 one"
                    className="w-full rounded-lg border border-zinc-200 bg-transparent p-2 text-sm text-zinc-900 focus:outline-none focus:ring-2 focus:ring-brand-500" />
                  <div className="mt-1 flex gap-2 text-xs">
                    <button type="submit" disabled={busy || !note.trim()} className="rounded-md bg-brand-600 px-2 py-1 font-medium text-white hover:bg-brand-700 disabled:opacity-50">Add issue</button>
                    <span className="self-center text-zinc-500">then press Fix (or Still needs work) to send it to the agent</span>
                    <button type="button" onClick={() => setEditing(null)} className="rounded-md px-2 py-1 text-zinc-600 hover:bg-zinc-100">Cancel</button>
                  </div>
                </form>
              )}
              {matter && scope && (
                <p className={cn("mb-3 text-xs", coverage === "incomplete" || coverage === "unverified" ? "rounded-lg bg-amber-50 px-2.5 py-2 text-amber-900" : "text-zinc-600")}>{plainKeys(scope)}</p>
              )}
              {matter && report && investigation && <InvestigationPanel path={pathname} report={report} state={investigation} flags={flags} />}
              {finding && <p className={cn("mb-3", finding.kind === "notes" ? "text-zinc-600" : "rounded-lg bg-amber-50 px-2.5 py-2 text-amber-900")}>{plainKeys(finding.detail)}</p>}
              {!finding && review?.ai_page_issue && (!matter || (!review.ai_page_issue.startsWith("Coverage ") && coverage === "checked")) && (
                <p className="mb-3 rounded-lg bg-amber-50 px-2.5 py-2 text-amber-900">{plainKeys(review.ai_page_issue)}</p>
              )}
              {undecidedFlags.length + undecidedFound.length >= 2 && (
                <div className="mb-2 flex items-center justify-between gap-2 rounded-lg bg-zinc-50 px-2.5 py-1.5 text-xs text-zinc-600" aria-live="polite">
                  <span>
                    {deciding
                      ? `Saving ${Math.min(deciding.done + 1, deciding.total)} of ${deciding.total}…`
                      : `All ${undecidedFlags.length + undecidedFound.length} undecided`}
                  </span>
                  <div className="flex shrink-0 gap-0.5">
                    <Tip label="Yes to all: fix every flag, add every found entry (on Fix)">
                      <button type="button" disabled={busy || !!deciding} onClick={() => decideAll("agree")} aria-label="Yes to all" aria-busy={deciding?.verdict === "agree"}
                        className="rounded-full p-1.5 text-zinc-500 hover:bg-zinc-200 disabled:opacity-60">
                        {deciding?.verdict === "agree" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ThumbsUp className="h-3.5 w-3.5" />}
                      </button>
                    </Tip>
                    <Tip label="No to all: leave every flag, reject every found entry">
                      <button type="button" disabled={busy || !!deciding} onClick={() => decideAll("disagree")} aria-label="No to all" aria-busy={deciding?.verdict === "disagree"}
                        className="rounded-full p-1.5 text-zinc-500 hover:bg-zinc-200 disabled:opacity-60">
                        {deciding?.verdict === "disagree" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ThumbsDown className="h-3.5 w-3.5" />}
                      </button>
                    </Tip>
                  </div>
                </div>
              )}
              {flags.length > 0 && (
                <ol className="mb-3 space-y-2">
                  {flags.map((flag, index) => (
                    <li key={index} className={cn("rounded-lg border px-2.5 py-2", flag.verdict === "disagree" || flag.fixed || flag.setAside ? cn("border-zinc-100", !hasUnverifiedHandledFlags([flag]) && "opacity-60") : "border-zinc-200")}>
                      <div className="flex items-start justify-between gap-2">
                        <a href={flag.key ? `#timeline-${flag.key}` : undefined} className="min-w-0">
                          <span className="text-xs font-semibold uppercase tracking-wide text-amber-700">
                            {flag.source === "investigation" && flag.finding ? <>{INVESTIGATION_FINDING_LABELS[flag.finding]} <span className="font-normal normal-case tracking-normal text-zinc-500">· from the records</span></> : FLAG_PROBLEM_LABELS[flag.problem]}
                          </span>
                          <p className="text-zinc-800">{plainKeys(flag.reason)}</p>
                          {flag.fix && !flag.fixed && !flag.setAside && flag.problem !== "editor_issue" && (
                            <p className="mt-1 rounded-md bg-brand-50 px-2 py-1 text-xs text-brand-900">
                              <span className="font-semibold">Suggested fix:</span> {flag.fix}
                            </p>
                          )}
                          {/* A finding about the whole page quotes the whole page; the page itself is behind the bar. */}
                          {!(flag.source === "investigation" && !flag.key) && <p className="mt-0.5 line-clamp-2 text-xs text-zinc-500">{flag.excerpt}</p>}
                        </a>
                        <div className={cn("flex shrink-0 gap-0.5", (flag.fixed || flag.setAside) && "hidden")}>
                          {flag.verdict !== "disagree" && (
                            <Tip label={flag.note ? "Edit instructions for the agent" : "Add instructions for the agent"}>
                              <button type="button" disabled={busy} onClick={() => { setNote(flag.note || ""); setEditing(index); }}
                                aria-label={flag.note ? "Edit instructions for the agent" : "Add instructions for the agent"}
                               
                                className={cn("rounded-full p-1.5", flag.note ? "bg-brand-100 text-brand-700" : "text-zinc-400 hover:bg-zinc-100")}>
                                <Pencil className="h-3.5 w-3.5" />
                              </button>
                            </Tip>
                          )}
                          {flag.problem !== "editor_issue" && (["agree", "disagree"] as const).map((verdict) => (
                            <Tip key={verdict} label={verdict === "agree" ? "Yes, fix it" : "No, leave it"}>
                              <button type="button"
                                aria-label={verdict === "agree" ? "Yes, fix it" : "No, leave it"}
                               
                                aria-pressed={flag.verdict === verdict}
                                onClick={() => rate(index, flag.verdict === verdict ? null : verdict)}
                                className={cn("rounded-full p-1.5",
                                  flag.verdict === verdict ? (verdict === "agree" ? "bg-red-100 text-red-700" : "bg-zinc-200 text-zinc-700") : "text-zinc-400 hover:bg-zinc-100")}>
                                {verdict === "agree" ? <ThumbsUp className="h-3.5 w-3.5" /> : <ThumbsDown className="h-3.5 w-3.5" />}
                              </button>
                            </Tip>
                          ))}
                        </div>
                      </div>
                      {flag.source === "investigation" && !flag.fixed && <ProposedEntry flag={flag} />}
                      {flag.research?.sources?.length ? <InvestigationEvidence path={pathname} sources={flag.research.sources} /> : flag.research && (
                        <div className="mt-2 rounded-md bg-zinc-50 p-2 text-xs text-zinc-700">
                          <p className="font-medium">{flag.research.verified ? "Verified record excerpt" : "Research evidence (unverified)"}</p>
                          {flag.research.quote && <blockquote className="mt-1 border-l-2 border-zinc-300 pl-2 whitespace-pre-wrap">“{flag.research.quote}”</blockquote>}
                          {flag.research.explanation && <p className="mt-1">{flag.research.explanation}</p>}
                          {recordEvidenceHref(pathname, flag.research) && <a className="mt-1 inline-block font-medium text-brand-700 underline" target="_blank" rel="noreferrer" href={recordEvidenceHref(pathname, flag.research)!}>Read record · {flag.research.ref}</a>}
                        </div>
                      )}
                      {matter && report && <InvestigationBeside path={pathname} report={report} flag={flag} flags={flags} />}
                      {flag.setAside && <p className="mt-1.5 text-xs font-medium text-amber-800">Set aside by staff · not fixed</p>}
                      {flag.fixed && (
                        <div className={cn("mt-1.5 text-xs", flag.recheck && !flag.recheck.holds ? "text-amber-800" : "text-emerald-700")}>
                          <p className="flex items-center gap-1 font-medium"><Check className="h-3.5 w-3.5" />
                            {flag.recheck && !flag.recheck.holds ? "Applied · not fully verified" : flag.recheck?.holds
                              ? flag.recheck.checked ? "Fixed · checked against the records" : "Fixed · change seen on page" : "Fixed"}
                          </p>
                          {flag.recheck?.reason && <p className="mt-1">{flag.recheck.reason}</p>}
                        </div>
                      )}
                      {!flag.fixed && !flag.setAside && flag.recheck && !flag.recheck.holds && <p className="mt-1.5 text-xs font-medium text-amber-700">The agent&apos;s fix didn&apos;t hold when checked: {flag.recheck.reason}</p>}
                      {!flag.fixed && !flag.setAside && flag.verdict !== "disagree" && (editing === index ? (
                        <form className="mt-2" onSubmit={(e) => { e.preventDefault(); submit("flag_note", { index: String(index), note }); }}>
                          <textarea autoFocus rows={2} value={note} onChange={(e) => setNote(e.target.value)}
                            placeholder="Tell the agent what to do, e.g. move it to the 2022 budget topic"
                            className="w-full rounded-lg border border-zinc-200 bg-transparent p-2 text-xs text-zinc-900 focus:outline-none focus:ring-2 focus:ring-brand-500" />
                          <div className="mt-1 flex gap-2 text-xs">
                            <button type="submit" disabled={busy} className="rounded-md bg-brand-600 px-2 py-1 font-medium text-white hover:bg-brand-700">Save</button>
                            <button type="button" onClick={() => setEditing(null)} className="rounded-md px-2 py-1 text-zinc-600 hover:bg-zinc-100">Cancel</button>
                          </div>
                        </form>
                      ) : (
                        flag.note && flag.problem !== "editor_issue" ? <p className="mt-1.5 rounded-md bg-zinc-50 px-2 py-1 text-xs text-zinc-700"><span className="font-medium">Your instructions:</span> {flag.note}</p> : null
                      ))}
                      {!flag.fixed && !flag.setAside && flag.verdict === "agree" && !removable(flag.key) && (
                        <button type="button" disabled={busy} onClick={() => submit("handled", { index: String(index) })}
                          className="mt-1.5 text-xs font-medium text-zinc-600 hover:underline">Mark handled</button>
                      )}
                      {!flag.fixed && !flag.setAside && removable(flag.key) && flag.verdict !== "disagree" && (
                        confirming === flag.key ? (
                          <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
                            <span className="text-zinc-600">
                              {flag.key!.startsWith("background-") ? "Take this entry off this page? Its own topic keeps it." : "Remove this entry from the page?"}
                            </span>
                            <button type="button" disabled={busy} onClick={() => { submit("remove_entry", { key: flag.key! }); setConfirming(null); }}
                              className="rounded-md bg-red-600 px-2 py-1 font-medium text-white hover:bg-red-700">Remove</button>
                            <button type="button" onClick={() => setConfirming(null)} className="rounded-md px-2 py-1 text-zinc-600 hover:bg-zinc-100">Cancel</button>
                          </div>
                        ) : (
                          <button type="button" disabled={busy} onClick={() => setConfirming(flag.key)}
                            className="mt-1.5 text-xs font-medium text-red-700 hover:underline">
                            Remove from page
                          </button>
                        )
                      )}
                    </li>
                  ))}
                </ol>
              )}
              {links && (
                <div className="mb-3">
                  <p className="text-xs text-zinc-500">
                    {searching ? <span className="inline-flex items-center gap-1.5"><Loader2 className="h-3 w-3 animate-spin" />Searching meetings and reports for entries missing…</span>
                      : suggestions.length ? (links.findJob?.status === "succeeded" ? <>The search found {suggestions.length} {suggestions.length === 1 ? "entry" : "entries"} to decide · {reviewTime(links.findJob.finished_at)}</> : null)
                      : links.findJob?.status === "succeeded" ? <>No missing entries found · {reviewTime(links.findJob.finished_at)}</>
                      : links.findJob?.status === "failed" ? "The search for missing entries didn't finish. Check again to retry."
                      : null}
                  </p>
                  {suggestions.length > 0 && (
                    <ol className="mt-2 space-y-2">
                      {suggestions.filter((s) => showUnlikely || s.score == null || s.score >= UNLIKELY).map((s) => {
                        // The one being decided shows it at once: the pressed button spins and the card fades.
                        const deciding = (pending === "accept" || pending === "reject") && save.formData?.get("table") === s.table
                          && save.formData?.get("id") === String(s.id) ? pending : null;
                        return (
                        <li key={`${s.table}-${s.id}`} className={cn("rounded-lg border border-brand-200 px-2.5 py-2 transition-opacity", deciding && "opacity-60")}>
                          {/* Decided like a flag: 👍 adds it to the page, 👎 says it doesn't belong. */}
                          <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                          <span className="text-xs font-semibold uppercase tracking-wide text-brand-700">
                            Possibly missing · {s.kind === "related" ? "related topic" : s.kind === "report" ? "annual report" : "meeting item"}{s.date && s.kind !== "report" ? ` · ${s.date.slice(0, 10)}` : ""}
                            {s.score != null && <span className="ml-1 font-normal normal-case tracking-normal text-zinc-500" title="How likely the linking model thinks it belongs">· {Math.round(s.score * 100)}% likely</span>}
                          </span>
                          {s.href ? <a href={s.href} target="_blank" rel="noreferrer" className="block text-zinc-900 hover:underline">{s.title}</a> : <p className="text-zinc-900">{s.title}</p>}
                          {s.topic && (
                            <p className="mt-0.5 text-xs text-amber-800">
                              Already a step of another topic: <a href={`/matters/${s.topic.slug}`} target="_blank" rel="noreferrer" className="font-medium underline">{s.topic.title}</a>.
                              {" "}<ThumbsUp className="inline h-3 w-3 align-[-2px]" aria-hidden="true" /> adds it here as a mention only; its steps stay on that topic.
                            </p>
                          )}
                          {s.reason && <p className="mt-0.5 text-zinc-700">{s.reason}</p>}
                          {s.quote && (
                            <p className="mt-0.5 line-clamp-3 text-xs text-zinc-500">
                              {s.foundIn && <span className="font-medium text-zinc-600">{FOUND_IN[s.foundIn]}: </span>}“{s.quote}”
                            </p>
                          )}
                          </div>
                          <div className="flex shrink-0 gap-0.5">
                            <Tip label={review?.kind === "properties" ? "Yes, link it to this address now" : s.agreed ? "Agreed: Fix adds it. Click to take it back" : s.topic ? "Yes, add it here as a mention (on Fix)" : "Yes, add it (on Fix)"}>
                              <button type="button" disabled={busy} aria-pressed={s.agreed}
                                onClick={() => submit("accept", { table: s.table, id: String(s.id), agree: s.agreed ? "0" : "1" })}
                                aria-label="Yes, add it to the page"
                                className={cn("rounded-full p-1.5", s.agreed ? "bg-red-100 text-red-700" : "text-zinc-400 hover:bg-zinc-100")}>
                                {deciding === "accept" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ThumbsUp className="h-3.5 w-3.5" />}
                              </button>
                            </Tip>
                            <Tip label="No, it doesn't belong">
                              <button type="button" disabled={busy} onClick={() => submit("reject", { table: s.table, id: String(s.id) })}
                                aria-label="No, it doesn't belong" className="rounded-full p-1.5 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700">
                                {deciding === "reject" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ThumbsDown className="h-3.5 w-3.5" />}
                              </button>
                            </Tip>
                          </div>
                          </div>
                        </li>
                        );
                      })}
                    </ol>
                  )}
                  {suggestions.some((s) => s.score != null && s.score < UNLIKELY) && (
                    <button type="button" onClick={() => setShowUnlikely((v) => !v)} className="mt-2 text-xs font-medium text-zinc-500 hover:text-zinc-800">
                      {showUnlikely ? "Hide" : "Show"} {suggestions.filter((s) => s.score != null && s.score < UNLIKELY).length} unlikely {suggestions.filter((s) => s.score != null && s.score < UNLIKELY).length === 1 ? "match" : "matches"} (the linking model puts them under 10%)
                    </button>
                  )}
                </div>
              )}
                </>
              )}
              {save.data?.message && savedHere && <p className="mb-3 rounded-lg bg-zinc-50 px-2.5 py-2 text-xs text-zinc-700">{save.data.message}</p>}
              {/* The page tools belong with the check: folded away with it while the agent's report is shown. */}
              {(!agentMode || showCheck) && (
                <>
              <details className="text-xs text-zinc-500">
                <summary className="cursor-pointer select-none font-medium text-zinc-600">What it looks for</summary>
                <ul className="mt-1.5 list-disc space-y-0.5 pl-4">
                  {Object.values(FLAG_PROBLEM_LABELS).map((label) => <li key={label}>{label}</li>)}
                </ul>
                <p className="mt-1.5">Check reads the public page and compares its claims with available records. On topic pages, it also looks for missing entries, and then investigates the City's records on its own for later decisions, conflicts and entries about something else. You decide what to change.</p>
              </details>
              <div className="mt-3 flex flex-wrap items-center justify-between gap-1 border-t border-zinc-100 pt-3">
                <button type="button" disabled={busy} onClick={() => submit("check")}
                  className="inline-flex min-h-10 items-center gap-1.5 rounded-lg px-1.5 text-sm font-medium text-zinc-600 hover:bg-zinc-50">
                  <RefreshCw className="size-3.5" />{review?.ai_checked_at ? "Check again" : "Check this page"}
                </button>
                {agreed > 0 && !fixing ? (
                  <button type="button" disabled={busy || savingRatings > 0} onClick={() => submit("needs_work")}
                    className="inline-flex min-h-10 items-center gap-1.5 rounded-xl bg-brand-700 px-3 text-sm font-medium text-white hover:bg-brand-800 disabled:opacity-60">
                    {spinner("needs_work")}Fix {agreed}
                  </button>
                ) : review?.ai_checked_at && !review.status && !open_ && !suggestions.length && !searching && !ackPending ? (
                  <button type="button" disabled={busy} onClick={() => markReviewed()}
                    className="inline-flex min-h-10 items-center gap-1.5 rounded-xl bg-brand-700 px-3 text-sm font-medium text-white hover:bg-brand-800 disabled:opacity-60">
                    {spinner("reviewed")}Mark reviewed
                  </button>
                ) : null}
              </div>
                </>
              )}
            </>
        </div>
      )}
      {sourcing && links && (
        <SourceCard path={pathname} sources={links.sources || []} onClose={() => setSourcing(false)}
          onChanged={() => { load.load(`/api/page-review?path=${encodeURIComponent(pathname)}`); revalidator.revalidate(); }} />
      )}
      {hiding && (
        <div className="w-full rounded-2xl border border-dashed border-red-300 bg-surface p-4 text-sm shadow-lg sm:w-[26rem]">
          {hidden ? (
            <>
              <p className="font-semibold text-zinc-900">Hidden from the public</p>
              <p className="mt-1 text-xs text-zinc-600">Anyone who isn't staff gets “not found” here. The reason is in this page's internal note.</p>
              <div className="mt-3 flex gap-2">
                <button type="button" disabled={busy} onClick={() => { submit("unhide_page"); setHiding(false); }}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-brand-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-brand-700"><Eye className="h-3.5 w-3.5" />Make it public again</button>
                <button type="button" onClick={() => setHiding(false)} className="rounded-lg px-3 py-1.5 text-xs text-zinc-600 hover:bg-zinc-100">Close</button>
              </div>
            </>
          ) : (
            <form onSubmit={(e) => { e.preventDefault(); if (!hideNote.trim()) return; submit("hide_page", { note: hideNote.trim() }); setHiding(false); setHideNote(""); }}>
              <p className="font-semibold text-zinc-900">Hide this page?</p>
              <p className="mt-1 text-xs text-zinc-600">
                It goes at once: anyone who isn't staff gets “not found”, and search engines drop it.
                {links ? " The topic also leaves topic lists, links and search." : ""} You can make it public again from here.
              </p>
              <label className="mt-3 grid gap-1 text-xs">
                <span className="font-medium text-zinc-800">Why? <span className="font-normal text-zinc-500">(saved as the page's internal note; only staff see it)</span></span>
                <textarea autoFocus required rows={2} maxLength={1000} value={hideNote} onChange={(e) => setHideNote(e.target.value)}
                  className="rounded-lg border border-zinc-300 bg-surface px-2.5 py-1.5 text-sm" placeholder="e.g. Names a resident's medical details; checking with the City" />
              </label>
              <div className="mt-3 flex gap-2">
                <button type="submit" disabled={busy || !hideNote.trim()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-red-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-red-700 disabled:opacity-50"><EyeOff className="h-3.5 w-3.5" />Hide page</button>
                <button type="button" onClick={() => setHiding(false)} className="rounded-lg px-3 py-1.5 text-xs text-zinc-600 hover:bg-zinc-100">Cancel</button>
              </div>
            </form>
          )}
        </div>
      )}
      {links && (
        <TopicEditDialog open={editOpen} onOpenChange={setEditOpen} path={pathname}
          onSaved={() => load.load(`/api/page-review?path=${encodeURIComponent(pathname)}`)} />
      )}
      {/* On a phone the bar is docked to the whole bottom edge (the margins undo the container's insets): what the
          page is at sits on the left, the actions on the right. From sm up it is a pill sized to its content, with
          the arrow anchored as the status changes. */}
      <div data-review-dock className="pointer-events-none -mx-3 -mb-[max(1rem,env(safe-area-inset-bottom))] flex w-[calc(100%+1.5rem)] justify-end sm:mx-0 sm:mb-0 sm:w-fit sm:min-w-[min(268px,100%)] sm:max-w-full">
      <div role="group" aria-label="Page review controls" className={cn(
        "pointer-events-auto flex w-full items-center border-t border-zinc-200 bg-surface px-2 pb-[env(safe-area-inset-bottom)] text-sm font-medium text-zinc-700",
        "shadow-[0_-2px_12px_rgba(15,36,40,0.06)] sm:w-auto sm:max-w-full sm:rounded-full sm:border-0 sm:pb-0 sm:pl-1 sm:pr-0 sm:ring-1 sm:ring-black/10",
        "sm:shadow-[0_3px_14px_rgba(15,36,40,0.12),0_12px_36px_rgba(15,36,40,0.08)]",
        "[&_button]:disabled:opacity-50 [&_button]:focus-visible:outline-2 [&_button]:focus-visible:outline-brand-600",
      )}>
        {inQueue || checking ? (
          <>
          <span role="status" className="mr-auto flex h-11 shrink-0 items-center gap-1.5 px-2 text-brand-800 sm:mr-0">
            {checkStatus === "running" ? <Loader2 aria-hidden="true" className="size-4 motion-safe:animate-spin" /> : <Clock3 aria-hidden="true" className="size-4" />}
            <span className="[text-box:trim-both_cap_alphabetic]">
              {queueLabel}
            </span>
          </span>
          {checkReport && (
            <Tip label="Fix report">
              <button type="button" onClick={() => setOpen(!open)} aria-label="Fix report" aria-expanded={open} className={cn(tool, "text-brand-800")}><Wrench className="size-4" /></button>
            </Tip>
          )}
          </>
        ) : (
          <>
            {stepping ? (
              <>
                <span ref={setStepSlot} className="contents" />
                {/* Looks good in one press when nothing is left over; otherwise the panel says what is (amber dot). */}
                <Tip label={unrated > 0 || open_ > 0 ? "Looks good… (something is still open)" : "Looks good"}>
                  <button type="button" disabled={busy} aria-label="Looks good" onClick={() => (unrated > 0 || (open_ > 0 && review?.status === "fixed") ? setOpen(true) : markReviewed())}
                    className={cn(tool, "relative ml-auto text-emerald-700 sm:ml-0")}>
                    {pending === "reviewed" ? <Loader2 className="size-4 animate-spin" /> : <Check className="size-5" />}
                    {(unrated > 0 || open_ > 0) && <span aria-hidden="true" className="absolute right-1 top-2 size-1.5 rounded-full bg-amber-500" />}
                  </button>
                </Tip>
              </>
            ) : (
            <>
            <Tip label={checkHint}>
              <button type="button" disabled={busy} aria-expanded={canExpand ? open : undefined}
                onClick={() => canExpand ? setOpen(!open) : submit("check")}
                className={cn("mr-auto flex h-11 min-w-0 items-center justify-center gap-1 whitespace-nowrap rounded-full px-2 hover:bg-brand-50 sm:mr-0",
                  failedCheck ? "text-red-700" : review?.ai_checked_at && !count && !investigating && (unsettled || coverage === "incomplete" || coverage === "unverified") ? "text-amber-800" : "text-brand-800")}>
                {failedCheck ? <RefreshCw className="size-4" /> : searching || fixing || (investigating && !count && review?.status !== "fixed") ? <Loader2 className="size-4 motion-safe:animate-spin" />
                  : review?.status === "fixed" ? <Wrench className="size-4" />
                  : count ? null : <Sparkles className={cn("size-4 shrink-0", finding?.kind === "notes" && "max-[359px]:hidden")} />}
                <span className={cn("[text-box:trim-both_cap_alphabetic]", finding?.kind === "notes" && "max-[359px]:text-xs")}>{checkLabel}</span>
                {!!count && !failedCheck && <span className="rounded-full bg-brand-700 px-1.5 text-xs font-semibold leading-5 text-white">{count > 99 ? "99+" : count}</span>}
              </button>
            </Tip>
            <span aria-hidden="true" className="hidden h-4 w-px shrink-0 bg-zinc-200 sm:block" />
            </>
            )}
            {!stepping && !fixing && review?.status !== "fixed" && (
              <Tip label={review?.status === "reviewed" ? "Undo review" : "Mark reviewed"}>
                <button type="button" disabled={busy} aria-label={review?.status === "reviewed" ? "Undo review" : "Mark reviewed"}
                  onClick={() => review?.status === "reviewed" ? submit("clear") : markReviewed()}
                  className={cn(tool, review?.status === "reviewed" && "bg-emerald-50 text-emerald-700")}>
                  {pending === "clear" || pending === "reviewed" ? <Loader2 className="size-4 animate-spin" />
                    : review?.status === "reviewed" ? <Undo2 className="size-[18px]" /> : <Check className="size-5" />}
                </button>
              </Tip>
            )}
            {(!review?.status || review.status === "needs_work" || agreed > 0) && !fixing && (
              <Tip label={agreed ? `Send ${agreed} fixes${agreedWhat}` : issueLabel}>
                <button type="button" disabled={busy || savingRatings > 0} aria-label={issueLabel}
                  onClick={() => (agreed > 0 || review?.note ? submit("needs_work") : (setOpen(true), setNote(""), setEditing(-1)))}
                  className={cn(tool, (agreed || review?.status === "needs_work") && "text-amber-700")}>
                  {pending === "needs_work" ? <Loader2 className="size-4 animate-spin" />
                    : agreed || review?.note ? <Wrench className="size-[18px]" />
                    : <Flag className={cn("size-[18px]", review?.status === "needs_work" && "fill-current")} />}
                  <span className="sr-only">{issueLabel}</span>
                </button>
              </Tip>
            )}
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger aria-label={hidden ? "More actions, page hidden" : "More actions"} className={cn(tool, "relative data-[state=open]:bg-zinc-100")}>
                {hidden ? <EyeOff className="size-[18px] text-red-700" /> : <Ellipsis className="size-5" />}
                {!!(edited?.newEntries || edited?.photos || review?.internal_note) &&
                  <span aria-hidden="true" className="absolute right-2 top-2 size-1.5 rounded-full bg-amber-500" />}
              </DropdownMenuTrigger>
              <DropdownMenuContent side="top" align="end" sideOffset={10} collisionPadding={12}
                className="w-56 rounded-2xl border-zinc-200 p-1.5 shadow-xl [&_[role=menuitem]]:min-h-11 [&_[role=menuitem]]:gap-3 [&_[role=menuitem]]:rounded-xl">
                <DropdownMenuItem asChild><a href="/admin/reviews"><ListChecks />All reviews</a></DropdownMenuItem>
                {failedCheck && review?.ai_checked_at && <DropdownMenuItem onSelect={() => setOpen(true)}><CheckCheck />Previous check</DropdownMenuItem>}
                {stepping && <DropdownMenuItem onSelect={() => setOpen(true)}><Wrench />Fix report and flags</DropdownMenuItem>}
                {links && edited && <DropdownMenuItem onSelect={() => setEditOpen(true)}>
                  <Pencil />Edit this page
                  {!!(edited.newEntries || edited.photos) && <span className="ml-auto text-xs text-amber-700">{edited.newEntries ? `${edited.newEntries} new` : "Photos"}</span>}
                </DropdownMenuItem>}
                {links && <DropdownMenuItem onSelect={() => { setHiding(false); setSourcing(!sourcing); }}>
                  <Newspaper />Sources {!!links.sources?.length && <span className="ml-auto text-xs text-zinc-500">{links.sources.length}</span>}
                </DropdownMenuItem>}
                <DropdownMenuItem onSelect={() => window.dispatchEvent(new Event(OPEN_INTERNAL_NOTE))}>
                  <StickyNote />{review?.internal_note ? "Edit internal note" : "Add internal note"}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                {review?.status && !fixing && <DropdownMenuItem disabled={busy} onSelect={() => submit("clear")}><Undo2 />Clear review</DropdownMenuItem>}
                <DropdownMenuItem onSelect={() => { setSourcing(false); setHiding(!hiding); }} variant={hidden ? "default" : "destructive"}>
                  {hidden ? <Eye /> : <EyeOff />}{hidden ? "Show hidden page" : "Hide this page"}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        )}
        <Tip label={fixedRun ? "Next fixed page" : "Next page"}>
          <button type="button" disabled={savingHere && !fixing}
            onClick={() => navigate(`/admin/reviews/next?${fixedRun ? "status=fixed&" : ""}from=${encodeURIComponent(pathname)}`)}
            aria-label="Next page"
            className="group grid size-11 shrink-0 place-items-center rounded-full text-white">
            <span className="grid size-9 place-items-center rounded-full bg-brand-700 transition-colors group-hover:bg-brand-800 group-active:bg-brand-900">
              <ArrowRight aria-hidden="true" className="size-[18px]" />
            </span>
          </button>
        </Tip>
      </div>
      </div>
      {failedCheck && !checking && <p role="status" className="order-first rounded-xl bg-surface px-3 py-2 text-xs shadow">
        {loaded?.checkFailure || `Check failed.${review?.ai_checked_at ? " Previous review kept." : ""}`}
      </p>}
      {save.data?.checkQueueError && savedHere && <p role="status" className="order-first rounded-xl bg-surface px-3 py-2 text-xs shadow">{save.data.message}</p>}
      {save.data?.error && savedHere && <p className="order-first rounded-xl bg-surface px-3 py-2 text-xs text-red-700 shadow">{save.data.error}</p>}
    </div>
    </>
  );
}
