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

function headline(report: InvestigationReport, state: InvestigationState) {
  const added = report.added ?? 0;
  const flags = `${plural(added, "flag")} below, each with the records it rests on`;
  switch (state) {
    case "queued": return "Waiting for the Studio. It starts once no check or fix is running.";
    case "running": return "The Studio is searching and reading the City's records on this topic, beyond what the page shows. "
      + "This can take 15 minutes or more. You can leave: the result is kept here.";
    case "complete": return added ? `It followed every lead it found and added ${flags}.`
      : "It followed every lead it found and has nothing to propose. That covers the records listed here, not every record the City holds.";
    case "incomplete": return added ? `It did not finish. It added the ${flags}; the rest is listed as not finished.`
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

/** The records a flag from the investigation rests on, oldest first. Each is read again when Fix runs. */
export function InvestigationEvidence({ path, sources }: { path: string; sources: InvestigationSource[] }) {
  return (
    <div className="mt-2 rounded-md bg-zinc-50 p-2 text-xs text-zinc-700">
      <p className="font-medium">{sources.length === 1 ? "The record it rests on" : `The ${sources.length} records it rests on`} · read again at Fix</p>
      <Sources path={path} sources={sources} />
    </div>
  );
}

/** What the investigation that follows a topic's check looked into, established and left open, whatever its outcome. */
export function InvestigationPanel({ path, report, state, flags }: { path: string; report: InvestigationReport; state: InvestigationState; flags: PageFlag[] }) {
  const running = state === "queued" || state === "running";
  // Listed here unless it is in the flag list to be rated: a finding with no change to propose, one found on an
  // earlier version of the page, or one whose flag is no longer in the list.
  const listed = (f: NonNullable<InvestigationReport["findings"]>[number]) =>
    f.flagged && flags.some((flag) => flag.source === "investigation" && flag.key === f.key && flag.finding === f.kind && flag.reason === f.detail);
  const unflagged = (report.findings ?? []).filter((f) => !listed(f));
  const open = (report.leads ?? []).filter((l) => l.status === "open");
  const counts = report.counts;
  return (
    <section aria-label="Investigation of the records" data-investigation={state}
      className={cn("mb-3 rounded-lg border px-2.5 py-2 text-xs text-zinc-700",
        running ? "border-brand-200 bg-brand-50" : state === "complete" ? "border-zinc-200" : "border-amber-200 bg-amber-50")}>
      <div className="flex items-center gap-1.5 font-semibold uppercase tracking-wide">
        {running ? <Loader2 aria-hidden="true" className="h-3.5 w-3.5 motion-safe:animate-spin" /> : <FileSearch aria-hidden="true" className="h-3.5 w-3.5" />}
        <span>Investigation of the records · {STATUS[state]}</span>
      </div>
      <p className="mt-1 text-sm text-zinc-800">{headline(report, state)}</p>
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
      {open.length > 0 && (
        <details className="mt-2">
          <summary className="cursor-pointer select-none font-medium">Leads it left open ({open.length})</summary>
          <ul className="mt-1 list-disc space-y-0.5 pl-4">{open.map((lead, i) => <li key={i}>{lead.what}</li>)}</ul>
        </details>
      )}
    </section>
  );
}
