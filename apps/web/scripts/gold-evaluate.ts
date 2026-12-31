import { readFileSync, writeFileSync } from "node:fs";
import { selectHeldOut, score } from "./gold-evaluation";
import type { Candidate, GoldLabel, Assessment } from "./gold-evaluation";
const json = <T>(file: string): T => JSON.parse(readFileSync(file, "utf8"));
const [action, ...args] = process.argv.slice(2);
if (action === "select" && args.length >= 5) {
  const [population, seed, count, commit, output, ...exclusions] = args;
  if (!/^[a-f0-9]{40}$/.test(commit) || !exclusions.length) throw Error("Commit and development-set exclusions required");
  const excluded = new Set(exclusions.flatMap(f => json<{path: string}[]>(f).map(row=>row.path)));
  const selected = selectHeldOut(json<Candidate[]>(population), excluded, seed, Number(count));
  writeFileSync(output, JSON.stringify({ commit, seed, selected, primary: selected.map(c=>({path:c.path,human:"",complete:false,errors:[],decoys:[],chronology:[]})), secondary: selected.filter(c=>c.secondLabel).map(c=>({path:c.path,human:"",complete:false,errors:[],decoys:[],chronology:[]})) },null,2), {flag:"wx",mode:0o600});
} else if (action === "score" && args.length === 2) {
  console.log(JSON.stringify(score(json<GoldLabel[]>(args[0]),json<Assessment[]>(args[1])),null,2));
} else throw Error("Usage: select population.json seed count frozen-commit output.json exclusions.json ... | score labels.json assessments.json");
