/**
 * Scores the page check against what staff decided, read-only: it re-runs the check on pages whose flags staff
 * rated (nothing is written to page_reviews, no usage rows) and reports, per page and in total:
 *   - recall:      agreed flags that are still open (not fixed) which the check raised again;
 *   - regressions: agreed flags marked fixed which the check raised again (the fix didn't hold, or the check is wrong);
 *   - false alarms: flags staff disagreed with which the check raised again;
 *   - new:         flags on entries staff never rated (could be real; listed, not scored);
 *   - agreement:   with --runs 2+, how often two runs raise the same flags (run-to-run consistency).
 * Hand-kept cases in tests/gold/page-checks.json add `expect` (must raise) and `reject` (must not raise) flags.
 *
 *   node node_modules/.gold-checks.mjs [--days 14] [--limit 20] [--runs 1] [--paths /matters/a,/matters/b] [--origin https://openlangford.ca]
 *
 * The admin keys come from .env (repo root and apps/web); nothing secret is printed. Only the local Studio model runs; no paid fallback. Run from apps/web.
 */
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { readOnlyFetch } from "./gold-readonly";
import { writeFileSync } from "node:fs";
import { local } from "./studio-local.ts";
import { GoldCassette } from "./gold-cassette";
import { createClient } from "@supabase/supabase-js";

const here = resolve(process.cwd(), "scripts");
for (const file of [resolve(here, "../../../.env"), resolve(here, "../.env")]) {
  if (!existsSync(file)) continue;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, "$2");
  }
}
process.env.AI_USAGE_LOGGING = "false";
process.env.OPENAI_API_KEY = "";
process.env.STAFF_GLIMMER_MODEL = "muse-glimmer-1.5:latest";

const args = process.argv.slice(2);
const opt = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const days = Number(opt("--days") ?? 14);
const limit = Number(opt("--limit") ?? 20);
const runs = Math.max(1, Number(opt("--runs") ?? 1));
const only = opt("--paths")?.split(",").map((p) => p.trim()).filter(Boolean);
const origin = opt("--origin") ?? "https://openlangford.ca";

type Flag = { key: string | null; problem: string; reason: string; fix?: string | null; verdict: string | null; fixed?: boolean };
type HandCase = { path: string; expect?: Rule[]; reject?: Rule[]; lesson?: string };
type Rule = { key?: string | null; problem?: string; about?: string };

const matches = (rule: Rule, f: Flag) =>
  (rule.key === undefined || rule.key === f.key) && (!rule.problem || rule.problem.split("|").includes(f.problem))
  && (!rule.about || new RegExp(rule.about, "i").test(`${f.reason} ${f.fix || ""}`));
const same = (a: Flag, b: Flag) => a.key === b.key && a.problem === b.problem;
const label = (f: Flag) => `${f.key ?? "page"} ${f.problem}: ${f.reason.slice(0, 90)}`;

async function main() {
  const arm = opt("--arm") ?? "quick";
  if (!["quick", "investigator"].includes(arm)) throw Error("Unknown arm");
  if (arm === "investigator") {
    if (!only?.length) throw Error("Use explicit paths for investigator evaluation.");
    delete process.env.SUPABASE_SECRET_KEY;
  }
  const { setPageRenderer, renderPage } = await import("../app/lib/page-render.server");
  const { runCheck, readPage } = await import("../app/services/page-check.server");
  const recording = opt("--capture-evidence");
  const replaying = opt("--replay-evidence");
  if (recording && replaying) throw Error("Choose capture or replay");
  if ((recording || replaying) && !only?.length) throw Error("Use explicit paths for frozen runs");
  if (recording && existsSync(recording)) throw Error("Output cassette already exists; use --extend-evidence with a new output path");
  if (opt("--extend-evidence") && !recording) throw Error("Extension requires a new capture output file");
  const cassette = recording
    ? GoldCassette.load(opt("--extend-evidence") ?? recording, "capture")
    : replaying ? GoldCassette.load(replaying, "replay") : null;
  // Replay substitutes an inert URL and key. The cassette is the only transport.
  const url = replaying ? "http://127.0.0.1:1" : process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const key = replaying ? "offline-placeholder" : arm === "investigator"
    ? process.env.VITE_SUPABASE_PUBLISHABLE_DEFAULT_KEY : process.env.SUPABASE_SECRET_KEY;
  if (!url || !key || !process.env.PIPELINE_PYTHON) throw new Error("Set SUPABASE_URL, the appropriate public or staff key and PIPELINE_PYTHON.");
  const { runWithAiRequestContext } = await import("../app/services/ai/usage-sink.server");
  const supabase = createClient(url, key, { auth: { persistSession: false }, global: { fetch: readOnlyFetch(url, cassette ? cassette.wrap("database",fetch) : fetch, reason => cassette?.gaps.push(reason)) } });
  if (origin !== "https://openlangford.ca") throw new Error("Use the public origin and --fixtures for offline HTML");
  const fixtures = opt("--fixtures");
  const pageTransport = cassette?.wrap("page",fetch) ?? fetch;
  setPageRenderer((request) => {
    const url = new URL(request.url);
    if (url.origin !== origin || !/^\/matters\/[a-z0-9-]+$/.test(url.pathname)) throw new Error("Invalid gold path");
    return fixtures
      ? Promise.resolve(new Response(readFileSync(resolve(fixtures, url.pathname.split("/").pop()! + ".html"), "utf8")))
      : pageTransport(request, { redirect: "error" });
  });

  const hand = JSON.parse(readFileSync(resolve(here, "../tests/gold/page-checks.json"), "utf8")).cases as HandCase[];
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  // Avoid a wall-clock-dependent request in frozen evaluation, and don't include historical ratings in gold.
  const { data: rows } = cassette || arm === "investigator" ? {data: [] as any[]} : await supabase.from("page_reviews").select("path, status, ai_flags, ai_checked_at").like("path", "/matters/%")
    .gte("ai_checked_at", since).order("ai_checked_at", { ascending: false }).limit(400);
  const rated = (rows || []).filter((r: any) => (r.ai_flags as Flag[]).some((f) => f.verdict !== null)).map((r: any) => r.path as string);
  const paths = [...new Set([...(only ?? [...rated, ...hand.map((c) => c.path)])])].filter((p) => !only || only.includes(p)).slice(0, only ? undefined : limit);
  console.log(`${paths.length} pages (${rated.length} with staff ratings in the last ${days} days, ${hand.length} hand cases); ${runs} run(s) each; origin ${origin}`);

  const { withReviewTrace } = await import("../app/services/review-trace.server");
  const { investigateMatter, investigationToFlags, investigationReport } = await import("../app/services/matter-investigator.server");
  const { matterForPath } = await import("../app/services/page-links.server");
  const artifacts: unknown[] = [];
  const totals = { open: 0, openHit: 0, fixed: 0, fixedBack: 0, rejected: 0, rejectedBack: 0, expect: 0, expectHit: 0, reject: 0, rejectBack: 0, newFlags: 0, pairs: 0, agree: 0 };
  for (const path of paths) {
    const prior = ((rows || []).find((r: any) => r.path === path)?.ai_flags || []) as Flag[];
    const open = prior.filter((f) => f.verdict === "agree" && !f.fixed && f.problem !== "editor_issue");
    const fixed = prior.filter((f) => f.verdict === "agree" && f.fixed && f.problem !== "editor_issue");
    const rejected = prior.filter((f) => f.verdict === "disagree");
    const c = hand.find((h) => h.path === path);
    const results: Flag[][] = [];
    for (let i = 0; i < runs; i++) {
      const gapStart = cassette?.gaps.length ?? 0;
      try {
        const began = Date.now();
        const calls: { model: string; ms: number; inputTokens: number; outputTokens: number }[] = [];
        const result = await withReviewTrace(() => runWithAiRequestContext({ job: "gold:check_page", staffStudio: { local: async (request) => {
          const started = Date.now();
          const response = await local(request);
          calls.push({ model: request.model, ms: Date.now() - started, inputTokens: response.inputTokens, outputTokens: response.outputTokens });
          return response;
        } } }, async () => {
          if (arm === "quick") return { quick: await runCheck(supabase, origin, path) };
          const matterId = await matterForPath(supabase, path);
          if (!matterId) throw Error("No matter");
          const page = readPage(await renderPage(origin, path));
          const investigation = await investigateMatter(supabase, matterId, page);
          // Exactly what the Studio worker would be handed for the review bar. Nothing here saves it.
          const flags = investigationToFlags(investigation, page).map(({ pageDigest: _, ...flag }) => flag);
          return { investigation, handoff: { flags, report: investigationReport(investigation, flags) } };
        }));
        if ((cassette?.gaps.length ?? 0) > gapStart) throw Error("Frozen evidence incomplete: "+cassette!.gaps.slice(gapStart).join("; "));
        artifacts.push({ path, run: i, arm, elapsedMs: Date.now() - began, calls, trace: result.trace, result: result.value });
        if (result.value.handoff) {
          const { flags, report } = result.value.handoff;
          const cited = (sources: { date: string; ref: string; quote: string }[]) => sources.map((x) => `\n        ${x.date} ${x.ref} “${x.quote.slice(0, 160)}”`).join("");
          console.log(`\n${path}  (read-only: nothing was saved)\n  investigation ${report.status}: ${report.counts?.searches} lookups, ${report.counts?.reads} records read, ${report.timeline?.length ?? 0} dated steps, ${Math.round((Date.now() - began) / 1000)} s`);
          console.log(`  would add ${flags.length} unrated flag(s) to the review bar:`);
          for (const f of flags) console.log(`    [${f.key ?? "page"}] ${f.finding}: ${f.reason}\n      fix: ${f.fix}${cited(f.research?.sources ?? [])}`);
          const apart = (report.findings ?? []).filter((f) => !f.flagged);
          if (apart.length) console.log(`  found, not proposed for this page (${apart.length}):`);
          for (const f of apart) console.log(`    [${f.key ?? "page"}] ${f.kind}: ${f.detail}${f.elsewhere ?? f.observed ? `\n      ${f.elsewhere ?? f.observed}` : ""}${cited(f.sources)}`);
          if (report.gaps?.length) console.log(`  not finished:\n${report.gaps.map((g) => `    - ${g}`).join("\n")}`);
        }
        if (!result.value.quick) continue;
        const quick = result.value.quick;
        if (quick.model !== process.env.STAFF_GLIMMER_MODEL) throw new Error("Unexpected model");
        results.push(quick.flags.filter((f) => f.problem !== "editor_issue") as Flag[]);
      } catch (error) {
        artifacts.push({ path, run: i, arm, error: String(error) });
        console.log(`\n${path}\n  check failed: ${error instanceof Error ? error.message : error}`);
      }
    }
    if (!results.length) continue;
    const got = results[0];
    const hit = (f: Flag) => got.some((g) => same(g, f));
    const lines: string[] = [];
    for (const f of open) { totals.open++; if (hit(f)) totals.openHit++; else lines.push(`  MISSED (agreed, still open)  ${label(f)}`); }
    for (const f of fixed) { totals.fixed++; if (hit(f)) { totals.fixedBack++; lines.push(`  BACK (agreed and fixed)      ${label(f)}`); } }
    for (const f of rejected) { totals.rejected++; if (hit(f)) { totals.rejectedBack++; lines.push(`  FALSE ALARM (staff said no)  ${label(f)}`); } }
    for (const r of c?.expect || []) { totals.expect++; if (got.some((g) => matches(r, g))) totals.expectHit++; else lines.push(`  MISSED (hand case)           ${JSON.stringify(r)}`); }
    for (const r of c?.reject || []) { totals.reject++; const g = got.find((x) => matches(r, x)); if (g) { totals.rejectBack++; lines.push(`  REJECTED FLAG RAISED         ${label(g)}`); } }
    const fresh = got.filter((g) => !prior.some((p) => same(p, g)));
    totals.newFlags += fresh.length;
    for (const g of fresh) lines.push(`  new                          ${label(g)}`);
    for (let i = 1; i < results.length; i++) {
      const a = results[i - 1], b = results[i];
      const union = [...a, ...b.filter((f) => !a.some((x) => same(x, f)))];
      for (const f of union) { totals.pairs++; if (a.some((x) => same(x, f)) && b.some((x) => same(x, f))) totals.agree++; }
    }
    console.log(`\n${path}\n  open ${open.filter(hit).length}/${open.length} re-raised, fixed ${fixed.filter(hit).length}/${fixed.length} back, rejected ${rejected.filter(hit).length}/${rejected.length} back, ${fresh.length} new${c?.lesson ? `\n  hand case: ${c.lesson}` : ""}`);
    for (const l of lines) console.log(l);
  }
  if (recording) cassette!.save(recording);
  if (cassette?.gaps.length) { console.error("Evidence gaps: "+cassette.gaps.length+"; do not score incomplete runs."); process.exitCode=1; }
  if (opt("--output")) writeFileSync(opt("--output")!, JSON.stringify(artifacts, null, 2), { mode: 0o600, flag: "wx" });
  if (arm === "investigator") { console.log("Investigator outputs captured; label each finding independently before scoring."); return; }
  const pct = (a: number, b: number) => (b ? `${a}/${b} = ${Math.round((100 * a) / b)}%` : "n/a");
  console.log(`\nSCORECARD`);
  console.log(`  recall on open agreed flags:        ${pct(totals.openHit, totals.open)}   (higher is better)`);
  console.log(`  fixed flags raised again:           ${pct(totals.fixedBack, totals.fixed)}   (a fix that didn't hold, or a wrong check)`);
  console.log(`  false alarms (rejected, re-raised): ${pct(totals.rejectedBack, totals.rejected)}   (lower is better)`);
  console.log(`  hand cases: must-raise ${pct(totals.expectHit, totals.expect)}, must-not-raise broken ${pct(totals.rejectBack, totals.reject)}`);
  console.log(`  new flags on unrated entries:       ${totals.newFlags}   (not scored: rate them and they join the set)`);
  if (runs > 1) console.log(`  run-to-run agreement:               ${pct(totals.agree, totals.pairs)}`);
}

main().catch((error) => { console.error(error); process.exit(1); });
