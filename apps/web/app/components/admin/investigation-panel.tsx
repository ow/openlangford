import { FileSearch, Loader2 } from "lucide-react";
import {
  INVESTIGATION_FINDING_LABELS, recordEvidenceHref, reviewTime,
  type InvestigationReport, type InvestigationSource, type InvestigationState, type PageFlag,
} from "../../lib/page-review-types";
import { cn } from "../../lib/utils";

const STATUS: Record<InvestigationState, string> = {
  queued: "Queued", running: "Running", complete: "Finished", incomplete: "Incomplete", failed: "Did not finish", stale: "Page changed",
};
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** A record's date as a reader writes it. Anything that is not a plain calendar date is shown as it came. */
const day = (date: string) => {
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const at = parts ? new Date(Date.UTC(+parts[1], +parts[2] - 1, +parts[3])) : null;
  return at && at.toISOString().startsWith(date)
    ? at.toLocaleDateString("en-CA", { timeZone: "UTC", year: "numeric", month: "short", day: "numeric" }) : date;
};
const took = (seconds: number) => (seconds < 60 ? "under a minute" : `${Math.round(seconds / 60)} min`);

function headline(report: InvestigationReport, state: InvestigationState, backsFlag: boolean) {
  const added = report.added ?? 0;
  const flags = `${plural(added, "flag")} below, each with the records it rests on`;
  switch (state) {
    case "queued": return "Waiting for the Studio. It starts once no check or fix is running.";
    case "running": return "The Studio is searching and reading the City's records on this topic, beyond what the page shows. "
      + "This can take 15 minutes or more. You can leave: the result is kept here.";
    case "complete": return added ? `It followed every lead it found and added ${flags}.`
      : backsFlag ? "It followed every lead it found and added no flag of its own. What it found is shown with the flag it bears on, below."
      : "It followed every lead it found and has nothing to propose. That covers the records listed here, not every record the City holds.";
    case "incomplete": return added ? `It did not finish. It added the ${flags}; the rest is listed as not finished.`
      : backsFlag ? "It did not finish and added no flag of its own. What it did find is shown with the flag it bears on, below."
      : "It did not finish and proved nothing to change. Treat this topic as not fully checked.";
    case "failed": return "It produced no result, and added nothing. Press Check again to retry.";
    case "stale": return "The page changed while it ran, so nothing was added to the flags. Press Check again to investigate the page as it is now.";
  }
}

function Sources({ path, sources, dated = true }: { path: string; sources: InvestigationSource[]; dated?: boolean }) {
  return (
    <ol className="mt-1 space-y-1.5">
      {sources.map((s, i) => {
        const href = recordEvidenceHref(path, s);
        return (
          <li key={`${s.ref}-${i}`}>
            <blockquote className="border-l-2 border-zinc-300 pl-2 whitespace-pre-wrap">“{s.quote}”</blockquote>
            <p className="mt-0.5 text-zinc-500">
              {dated && <>{day(s.date)}{" · "}</>}
              {href ? <a className="font-medium text-brand-700 underline" target="_blank" rel="noreferrer" href={href}>Read record · {s.ref}</a> : s.ref}
            </p>
          </li>
        );
      })}
    </ol>
  );
}

/** The exact timeline entry a "missing decision" finding adds when the editor agrees, or why Fix can add none. */
export function ProposedEntry({ flag }: { flag: Pick<PageFlag, "step" | "noStep"> }) {
  if (!flag.step) return flag.noStep ? (
    <p data-proposed-entry="none" className="mt-2 rounded-md bg-amber-50 p-2 text-xs text-amber-900">Fix cannot add this entry. {flag.noStep} Add it by hand.</p>
  ) : null;
  return (
    <div data-proposed-entry="shown" className="mt-2 rounded-md border border-brand-200 bg-white p-2 text-xs text-zinc-700">
      <p className="font-medium text-zinc-900">The entry Fix adds to the timeline if you agree</p>
      <div className="mt-1.5 rounded border border-zinc-200 p-2">
        <p className="text-zinc-500">{flag.step.date ? day(flag.step.date) : "Date not recorded"} · {flag.step.label}</p>
        <p className="font-medium text-zinc-900">{flag.step.title}</p>
        {flag.step.quote && <blockquote className="mt-1 border-l-2 border-brand-200 pl-2 italic">“{flag.step.quote}”</blockquote>}
      </div>
      {flag.step.proof && <p data-entry-proof className="mt-1.5 text-zinc-600">Why this item: {flag.step.proof}</p>}
      <p className="mt-1.5 text-zinc-500">Only this entry. The summary and status change only if you also agree with a status finding.</p>
    </div>
  );
}

/** The records a flag from the investigation rests on, oldest first. Each is read again when Fix runs. */
export function InvestigationEvidence({ path, sources }: { path: string; sources: InvestigationSource[] }) {
  return (
    <div className="mt-2 rounded-md bg-zinc-50 p-2 text-xs text-zinc-700">
      <p className="font-medium">{sources.length === 1 ? "The record it rests on" : `The ${sources.length} records it rests on`} · read again at Fix</p>
      <Sources path={path} sources={sources} />
    </div>
  );
}

type ReportFinding = NonNullable<InvestigationReport["findings"]>[number];
const ownFlag = (f: ReportFinding, flags: PageFlag[]) =>
  f.flagged && flags.some((flag) => flag.source === "investigation" && flag.key === f.key && flag.finding === f.kind && flag.reason === f.detail);
const open = (flag: PageFlag) => !flag.fixed && !flag.setAside;
/** Findings with no flag of their own that are about the entry a flag of the check is on. */
const besideFlag = (report: InvestigationReport, flag: PageFlag, flags: PageFlag[]) =>
  (report.findings ?? []).filter((f) => !f.elsewhere && !f.shown && f.key === flag.key && !ownFlag(f, flags));
/** A flag of the check that says a statement is wrong or unsupported. */
const DENIES = new Set<PageFlag["problem"]>(["unsupported", "wrong_detail", "page_issue"]);

/**
 * Under a flag the check raised: what the investigation found in the records about the same entry. Either it reached
 * the same conclusion with a record to show for it, or it found the entry's statements in the record, which an editor
 * should read before agreeing that something is wrong. It never rates the flag.
 */
export function InvestigationBeside({ path, report, flag, flags }: { path: string; report: InvestigationReport; flag: PageFlag; flags: PageFlag[] }) {
  if (flag.source === "investigation" || flag.problem === "editor_issue" || !open(flag)) return null;
  if (report.status !== "complete" && report.status !== "incomplete") return null;
  const found = besideFlag(report, flag, flags);
  const stated = DENIES.has(flag.problem) ? report.confirmed?.find((c) => c.key === flag.key) : undefined;
  if (!found.length && !stated) return null;
  return (
    <div data-investigation-beside className="mt-2 rounded-md border border-brand-200 bg-brand-50 p-2 text-xs text-zinc-700">
      <p className="flex items-center gap-1 font-medium"><FileSearch aria-hidden="true" className="h-3.5 w-3.5" />From the investigation of the records</p>
      {found.map((f, i) => (
        <div key={i} className="mt-1">
          <p className="text-zinc-800"><span className="font-semibold text-amber-700">{INVESTIGATION_FINDING_LABELS[f.kind]}.</span> {f.detail}</p>
          {f.sources.length > 0 && <Sources path={path} sources={f.sources} />}
        </div>
      ))}
      {!found.length && stated && (
        <div className="mt-1">
          <p className="text-zinc-800">It found {flag.key ? "this entry" : "the page's own statements"} in the record. Read {stated.sources.length === 1 ? "it" : "them"} before you agree that something here is wrong.</p>
          <Sources path={path} sources={stated.sources} />
        </div>
      )}
    </div>
  );
}

/** What the investigation that follows a topic's check looked into, established and left open, whatever its outcome. */
export function InvestigationPanel({ path, report, state, flags }: { path: string; report: InvestigationReport; state: InvestigationState; flags: PageFlag[] }) {
  const running = state === "queued" || state === "running";
  // Listed here unless it is in the flag list to be rated, or shown under the flag of the check it bears on: a finding
  // with no change to propose, one found on an earlier version of the page, or one whose flag is no longer in the list.
  const apart = (report.findings ?? []).filter((f) => !ownFlag(f, flags));
  const beside = (f: ReportFinding) => state !== "stale" && flags.some((flag) => flag.source !== "investigation" && flag.problem !== "editor_issue"
    && open(flag) && besideFlag(report, flag, flags).includes(f));
  // A true decision on another topic's bylaw or file: shown, and never proposed for this page.
  const elsewhere = state === "stale" ? [] : apart.filter((f) => f.elsewhere);
  // A decision the page already shows, with nothing above the timeline for it to change.
  const shown = state === "stale" ? [] : apart.filter((f) => f.shown && !f.elsewhere);
  // A step the records prove that Fix has no entry to add for, or that nothing proposes: an observation, with its source.
  const observed = state === "stale" ? [] : apart.filter((f) => f.observed && !f.elsewhere && !f.shown);
  const unflagged = apart.filter((f) => !elsewhere.includes(f) && !shown.includes(f) && !observed.includes(f) && !beside(f));
  const leadsOpen = (report.leads ?? []).filter((l) => l.status === "open");
  const counts = report.counts;
  return (
    <section aria-label="Investigation of the records" data-investigation={state}
      className={cn("mb-3 rounded-lg border px-2.5 py-2 text-xs text-zinc-700",
        running ? "border-brand-200 bg-brand-50" : state === "complete" ? "border-zinc-200" : "border-amber-200 bg-amber-50")}>
      <div className="flex items-center gap-1.5 font-semibold uppercase tracking-wide">
        {running ? <Loader2 aria-hidden="true" className="h-3.5 w-3.5 motion-safe:animate-spin" /> : <FileSearch aria-hidden="true" className="h-3.5 w-3.5" />}
        <span>Investigation of the records · {STATUS[state]}</span>
      </div>
      <p className="mt-1 text-sm text-zinc-800">{headline(report, state, apart.some(beside))}</p>
      {!running && counts && (
        <p className="mt-1 text-zinc-500">
          {plural(counts.searches, "lookup")} · {plural(counts.reads, "record")} read · {took(counts.seconds)}
          {report.finished_at ? ` · ${reviewTime(report.finished_at)}` : ""}
        </p>
      )}
      {!!report.gaps?.length && (
        <div className="mt-2">
          <p className="font-medium text-amber-900">Not finished</p>
          <ul className="mt-0.5 list-disc space-y-0.5 pl-4 text-amber-900">{report.gaps.map((gap) => <li key={gap}>{gap}</li>)}</ul>
        </div>
      )}
      {unflagged.length > 0 && (
        <details className="mt-2" open={state === "stale"}>
          <summary className="cursor-pointer select-none font-medium">
            {state === "stale" ? `Found on the earlier version of the page (${unflagged.length})` : `Found, not in the flag list (${unflagged.length})`}
          </summary>
          {state !== "stale" && <p className="mt-1 text-zinc-500">No change is proposed for these. Press Check again if one should be a flag.</p>}
          <ul className="mt-1 space-y-2">
            {unflagged.map((f, i) => (
              <li key={i}>
                <span className="font-semibold text-amber-700">{INVESTIGATION_FINDING_LABELS[f.kind]}</span>
                <p className="text-zinc-800">{f.detail}</p>
                {f.sources.length > 0 && <Sources path={path} sources={f.sources} />}
              </li>
            ))}
          </ul>
        </details>
      )}
      {shown.length > 0 && (
        <details className="mt-2" data-already-shown>
          <summary className="cursor-pointer select-none font-medium">Already on this page ({shown.length})</summary>
          <p className="mt-1 text-zinc-500">Nothing is proposed for these. The records below are what it read.</p>
          <ul className="mt-1 space-y-2">
            {shown.map((f, i) => (
              <li key={i}>
                <p className="text-zinc-800">{f.shown}</p>
                {f.sources.length > 0 && <Sources path={path} sources={f.sources.slice(-1)} />}
              </li>
            ))}
          </ul>
        </details>
      )}
      {observed.length > 0 && (
        <details className="mt-2" data-observed open>
          <summary className="cursor-pointer select-none font-medium">In the records, not proposed as an edit ({observed.length})</summary>
          <p className="mt-1 text-zinc-500">The records prove these steps. Fix adds nothing for them: a timeline entry needs an agenda item to link. Check the timeline against each.</p>
          <ul className="mt-1 space-y-2">
            {observed.map((f, i) => (
              <li key={i}>
                <p className="text-zinc-800">{f.detail}</p>
                <p className="text-zinc-500">{f.observed}</p>
                {f.sources.length > 0 && <Sources path={path} sources={f.sources.slice(-1)} />}
              </li>
            ))}
          </ul>
        </details>
      )}
      {elsewhere.length > 0 && (
        <details className="mt-2">
          <summary className="cursor-pointer select-none font-medium">About another topic or bylaw ({elsewhere.length})</summary>
          <p className="mt-1 text-zinc-500">Nothing is proposed for this page. If one does belong to this topic, add it as an issue of your own.</p>
          <ul className="mt-1 space-y-2">
            {elsewhere.map((f, i) => (
              <li key={i}>
                <p className="text-zinc-800">{f.detail}</p>
                <p className="text-zinc-500">{f.elsewhere}</p>
                {f.sources.length > 0 && <Sources path={path} sources={f.sources} />}
              </li>
            ))}
          </ul>
        </details>
      )}
      {!!report.timeline?.length && (
        <details className="mt-2">
          <summary className="cursor-pointer select-none font-medium">What the records show ({plural(report.timeline.length, "dated step")})</summary>
          <ol className="mt-1 space-y-2">
            {report.timeline.map((step, i) => (
              <li key={`${step.ref}-${i}`}>
                <p className="text-zinc-800"><span className="font-medium">{day(step.date)}</span> · {step.what}</p>
                <Sources path={path} sources={[step]} dated={false} />
              </li>
            ))}
          </ol>
        </details>
      )}
      {!!report.searched?.length && (
        <details className="mt-2">
          <summary className="cursor-pointer select-none font-medium">What it looked into ({report.searched.length})</summary>
          <ul className="mt-1 list-disc space-y-0.5 pl-4">{report.searched.map((line) => <li key={line}>{line}</li>)}</ul>
        </details>
      )}
      {leadsOpen.length > 0 && (
        <details className="mt-2">
          <summary className="cursor-pointer select-none font-medium">Leads it left open ({leadsOpen.length})</summary>
          <ul className="mt-1 list-disc space-y-0.5 pl-4">{leadsOpen.map((lead, i) => <li key={i}>{lead.what}</li>)}</ul>
        </details>
      )}
    </section>
  );
}
