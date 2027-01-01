import { FLAG_PROBLEM_LABELS, type PageFlag } from "./page-review-types";

/** A verdict that means the text the fix wrote doesn't hold against the records. */
const DOUBTED = new Set(["contradicted"]);

export type RecheckVerdicts = Map<string, { verdict: string; reason: string }>;

/**
 * Applies the fix agent's re-check to the flags it just fixed. `newlyFixed` are the indexes fixed in this run;
 * `scopes` maps each to the ids of the statements its fix wrote (the rewritten line, the summary and status). A fix
 * with none (a removal, a move, an answered question) can be seen on the page and counts as holding. A fix whose
 * statement the records affirmatively contradict is reopened (fixed: false, still agreed). If evidence is
 * incomplete, the already-applied edit remains fixed but unverified; Fix cannot apply it a second time.
 */
export function applyRecheck(flags: PageFlag[], newlyFixed: number[], scopes: Map<number, string[]>, verdicts: RecheckVerdicts, at: string) {
  const updated = [...flags];
  const failed: { index: number; reason: string }[] = [];
  const incomplete: { index: number; reason: string }[] = [];
  for (const index of newlyFixed) {
    const ids = scopes.get(index) || [];
    const bad = ids.map((id) => verdicts.get(id) ?? { verdict: "cannot_check", reason: "No verified re-check verdict was returned." }).find(v => DOUBTED.has(v.verdict));
    if (bad) {
      failed.push({ index, reason: bad.reason });
      updated[index] = { ...updated[index], fixed: false, recheck: { holds: false, at, checked: true, reason: bad.reason } };
    } else if (ids.some(id => verdicts.get(id)?.verdict !== "supported")) {
      const reason = ids.map(id => verdicts.get(id)).find(v => v && v.verdict !== "supported")?.reason
        ?? "No verified re-check verdict was returned.";
      incomplete.push({ index, reason });
      updated[index] = { ...updated[index], fixed: true, recheck: { holds: false, at, checked: false, reason } };
    } else {
      updated[index] = { ...updated[index], recheck: { holds: true, at, checked: ids.length > 0 } };
    }
  }
  return { flags: updated, held: newlyFixed.length - failed.length - incomplete.length, total: newlyFixed.length, failed, incomplete };
}

/** The line the agent's note opens its check paragraph with, e.g. "Checked: 3 of 3 fixes hold." */
export function recheckSummary(held: number, total: number, reread: number, failures: string[]): string {
  if (!total) return "";
  const unverified = Math.max(0, total - held - failures.length);
  const structural = Math.max(0, total - reread);
  const verified = Math.max(0, held - structural);
  const head = [
    reread ? `Checked: ${verified} of ${reread} ${reread === 1 ? "fix holds" : "fixes hold"}.` : "",
    structural ? `Applied: ${structural} structural ${structural === 1 ? "fix" : "fixes"} (not rechecked against the records).` : "",
    unverified ? `${unverified} already applied but not fully verified; check the source, do not apply again.` : "",
  ].filter(Boolean).join(" ");
  return [head, ...failures.map((f) => `• Doesn't hold: ${f}`)].join("\n");
}

/** An edit was saved before the recheck failed or timed out. Leave the flag out of Fix's actionable set,
 * and replace any stale recheck metadata so a previous successful check cannot appear current. */
export function markRecheckIncomplete(flags: PageFlag[], newlyFixed: number[], at: string, reason: string): PageFlag[] {
  return flags.map((flag, i) => newlyFixed.includes(i) ?
    { ...flag, fixed: true, recheck: { holds: false, checked: false, at, reason } } : flag);
}

export const flagLabel = (f: PageFlag) => FLAG_PROBLEM_LABELS[f.problem];
