import { createHash } from "node:crypto";

/** Population frozen by a read-only SQL export, before selecting the held-out sample. */
export type Candidate = { path: string; firstDate: string; kind: string; entries: number };
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
export function selectHeldOut(population: Candidate[], excluded: Set<string>, seed: string, size: number) {
  if (!seed || !Number.isSafeInteger(size) || size < 1) throw Error("Missing seed or invalid size");
  const groups = new Map<string, Candidate[]>();
  const seen = new Set<string>();
  for (const c of population) {
    if (excluded.has(c.path) || seen.has(c.path)) continue;
    if (!/^\/matters\/[a-z0-9-]+$/.test(c.path) || !/^\d{4}-\d\d-\d\d$/.test(c.firstDate) || !Number.isSafeInteger(c.entries) || c.entries < 0) throw Error("Invalid population record");
    seen.add(c.path);
    const year = +c.firstDate.slice(0, 4);
    const type = /bylaw|rezon/i.test(c.kind) ? "bylaw-rezone" : /permit/i.test(c.kind) ? "permit" : /correspond/i.test(c.kind) ? "correspondence" : /budget|policy|financ/i.test(c.kind) ? "budget-policy" : "other";
    const key = [year < 2015 ? "pre-2015" : year <= 2021 ? "2015-2021" : "2022+", type, c.entries <= 2 ? "0-2" : c.entries <= 8 ? "3-8" : "9+"].join("/");
    groups.set(key, [...(groups.get(key) ?? []), c]);
  }
  if (seen.size < size) throw Error("Population too small after exclusions");
  const compare = (a: string, b: string) => digest(seed + ":" + a).localeCompare(digest(seed + ":" + b));
  const strata = [...groups.keys()].sort(compare);
  for (const c of groups.values()) c.sort((a, b) => compare(a.path, b.path));
  const selected: (Candidate & { stratum: string; secondLabel: boolean })[] = [];
  while (selected.length < size) {
    for (const stratum of strata) {
      const c = groups.get(stratum)!.shift();
      if (c) selected.push({ ...c, stratum, secondLabel: false });
      if (selected.length === size) break;
    }
  }
  const double = new Set(selected.map(c => c.path).sort((a,b) => compare("double:" + a, "double:" + b)).slice(0, Math.ceil(size / 5)));
  return selected.map(c => ({ ...c, secondLabel: double.has(c.path) }));
}

export type ErrorType = "missing outcome" | "stale status" | "overstated" | "wrong detail" | "misplaced" | "duplicate";
export type GoldLabel = {
  path: string; human: string; complete: boolean;
  errors: { id: string; type: ErrorType; material: boolean; citation: string; description: string }[];
  decoys: { id: string; quotation: string; citation: string }[];
  chronology: { id: string; date: string; body: string; outcome: string; citation: string }[];
};
/** Humans map each output finding and chronology step to a gold ID (not a fuzzy AI score). */
export type Assessment = {
  path: string; arm: string; run: number; state: "verified-clean" | "incomplete" | "unverified" | "flagged" | "failed";
  elapsedMs: number; calls: number; inputTokens: number; outputTokens: number;
  findings: { goldErrorId: string | null; citationEntails: boolean | null; wrongRemovalDecoyId: string | null; removal: boolean }[];
  chronology: { goldId: string | null; dateCorrect: boolean; outcome: string }[];
  abstentions: { couldSettle: boolean }[];
};
export function score(labels: GoldLabel[], outputs: Assessment[]) {
  const byPath = new Map(labels.map(l => [l.path, l]));
  if (byPath.size !== labels.length || labels.some(l => !l.complete || !l.human)) throw Error("Incomplete human labels");
  if (!labels.length || !outputs.length) throw Error("Need labels and assessments");
  const report: Record<string, unknown> = Object.create(null);
  for (const arm of new Set(outputs.map(x => x.arm))) {
    const all = outputs.filter(x => x.arm === arm);
    const runs = all.filter(x => x.run === 0);
    // Never drop a missing or failed page from an arm, even on the second run.
    if (!runs.length) throw Error("No baseline run for this arm");
    for (const index of new Set(all.map(r => r.run))) {
      const batch = all.filter(r => r.run === index);
      if (!Number.isSafeInteger(index) || index < 0 || batch.length !== labels.length ||
          new Set(batch.map(r => r.path)).size !== labels.length || batch.some(r => !byPath.has(r.path)))
        throw Error("Missing, unknown or duplicate assessment; include explicit failed rows");
    }
    for (const row of all) {
      const label = byPath.get(row.path)!;
      if (row.state === "verified-clean" && (row.findings.length || row.abstentions.length))
        throw Error("A finding or abstention cannot count as verified clean");
      if (row.findings.some(f => f.wrongRemovalDecoyId !== null &&
          (!f.removal || !label.decoys.some(d => d.id === f.wrongRemovalDecoyId))))
        throw Error("Unknown decoy or non-removal");
      const ids = row.chronology.flatMap(s => s.goldId ? [s.goldId] : []);
      if (new Set(ids).size !== ids.length || ids.some(id => !label.chronology.some(c => c.id === id)))
        throw Error("Unknown or duplicate chronology step");
    }
    const good = runs.filter(r => r.state !== "failed");
    const clean = good.filter(r => r.state === "verified-clean");
    const findings = good.flatMap(r => r.findings);
    const assessed = findings.filter(f => f.citationEntails !== null);
    const hits = good.flatMap(r => [...new Set(r.findings.flatMap(f => f.goldErrorId ? [f.goldErrorId] : []))].map(id => {
      const error = byPath.get(r.path)!.errors.find(e => e.id === id);
      if (!error) throw Error("Unknown gold error ID");
      return error;
    }));
    const recall: Record<string, { found: number; total: number }> = {};
    for (const l of labels) for (const e of l.errors) (recall[e.type] ||= { found: 0, total: 0 }).total++;
    for (const h of hits) recall[h.type].found++;
    const times = good.map(r => r.elapsedMs).sort((a,b) => a-b);
    const quantile = (q: number) => times.length ? times[Math.ceil(times.length*q)-1] : null;
    const stability = all.filter(r => r.run > 0).map(r => {
      const first = runs.find(a => a.path === r.path);
      return first ? first.state === r.state && JSON.stringify(first.findings.map(f => f.goldErrorId).sort()) === JSON.stringify(r.findings.map(f => f.goldErrorId).sort()) : null;
    }).filter(x => x !== null);
    const steps = good.flatMap(r => r.chronology);
    const outcomeMatches = good.reduce((n, row) => n + row.chronology.filter(step =>
      step.goldId && byPath.get(row.path)!.chronology.some(c => c.id === step.goldId && c.outcome === step.outcome)).length, 0);
    report[arm] = {
      pagesExpected: labels.length, completed: good.length, failed: runs.length-good.length,
      incomplete: good.filter(r => r.state === "incomplete" || r.state === "unverified").length,
      completionRate: good.filter(r => r.state === "verified-clean" || r.state === "flagged").length / labels.length,
      verifiedClean: clean.length, missedMaterialOnClean: clean.filter(r => byPath.get(r.path)!.errors.some(e => e.material)).length,
      wrongRemovals: findings.filter(f => f.wrongRemovalDecoyId !== null).length, decoys: labels.reduce((n,l)=>n+l.decoys.length,0),
      removalsMissingCitationAssessment: findings.filter(f => f.removal && f.citationEntails !== true).length,
      citation: { entailed: assessed.filter(f => f.citationEntails).length, assessed: assessed.length, unassessed: findings.length-assessed.length },
      falsePositives: findings.filter(f => !f.goldErrorId).length, findings: findings.length, recall,
      chronology: { outcomeMatches, matched: steps.filter(s=>s.goldId).length, predicted: steps.length, expected: labels.reduce((n,l)=>n+l.chronology.length,0), datesCorrect: steps.filter(s=>s.goldId && s.dateCorrect).length },
      abstentions: { total: good.flatMap(r=>r.abstentions).length, couldSettle: good.flatMap(r=>r.abstentions).filter(a=>a.couldSettle).length },
      stability: { agreed: stability.filter(Boolean).length, pairs: stability.length },
      elapsedMs: { median: quantile(.5), p95: quantile(.95) },
      calls: good.reduce((n,r)=>n+r.calls,0), inputTokens: good.reduce((n,r)=>n+r.inputTokens,0), outputTokens: good.reduce((n,r)=>n+r.outputTokens,0),
    };
  }
  return report;
}
