import { existsSync, readFileSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { readOnlyFetch } from "./gold-readonly";
/** Local worker entrypoint, not an HTTP server. Python owns the lease, retries and guarded write. */
import { createClient } from "@supabase/supabase-js";
import { readPage, runCheck } from "../app/services/page-check.server";
import { reviewPath, reviewKind } from "../app/services/page-reviews.server";
import { renderPage, setPageRenderer } from "../app/lib/page-render.server";
import { runWithAiRequestContext } from "../app/services/ai/usage-sink.server";
import { STUDIO_MODEL } from "../app/services/ai/providers/studio.server";
import { local } from "./studio-local";
import { withReviewTrace } from "../app/services/review-trace.server";
import { matterForPath, proposeSteps } from "../app/services/page-links.server";
import { investigateMatter, investigationReport, investigationToFlags } from "../app/services/matter-investigator.server";
import { PageChangedError, studioSnapshot } from "./studio-snapshot";
import { createHash } from "node:crypto";

async function main() {
  const path = process.argv[2];
  // The public site, always. A loopback origin is for replaying a check against a local dev server and database.
  const loopback = /^http:\/\/(?:127\.0\.0\.1|localhost):\d{2,5}$/.test(process.env.REVIEW_ORIGIN ?? "");
  const origin = loopback ? process.env.REVIEW_ORIGIN! : "https://openlangford.ca";
  const url = new URL(path, origin);
  if (url.origin !== origin || url.pathname !== path || reviewPath(path) !== path ||
      process.env.STAFF_GLIMMER_MODEL !== STUDIO_MODEL) throw new Error("Invalid page check");
  const snapshot = studioSnapshot(url);
  setPageRenderer(snapshot.render);
  const endpoint = process.env.SUPABASE_URL!;
  const mode = process.argv[3];
  if (mode === "--investigate" || mode === "--snapshot") {
    // The separate investigator process gets only the public RLS key. The parent
    // checks priority without granting the investigator access to private jobs.
    if (process.env.SUPABASE_SECRET_KEY) throw new Error("The investigator must not have staff access");
    const db = createClient(endpoint, process.env.VITE_SUPABASE_PUBLISHABLE_DEFAULT_KEY!, {
      auth: { persistSession: false }, global: { fetch: readOnlyFetch(endpoint) },
    });
    if (mode === "--snapshot") {
      // What a check keeps for its investigation (the page as read, and its topic), without the check: for a
      // read-only run of the investigation, which has no staff key to run the check with. With "-" the page is
      // one kept from an earlier check instead, to investigate the page as it read then.
      const matter = await matterForPath(db, path);
      if (!matter) throw new Error("Not a topic the public can read");
      let page, digest;
      if (process.argv[4] === "-") {
        const kept = JSON.parse(readFileSync(0, "utf8"));
        if (kept.matter !== matter) throw new Error("That snapshot is of another topic's page");
        page = kept.page;
        if (!page?.heading || !Array.isArray(page.entries)) throw new Error("That is not a page snapshot");
        digest = createHash("sha256").update(JSON.stringify(page)).digest("hex");
      } else {
        page = readPage(await renderPage(origin, path));
        digest = await snapshot.checkedDigest();
      }
      process.stdout.write(JSON.stringify({ snapshot: JSON.stringify({ page, matter }), digest, trace: {}, ai_model: STUDIO_MODEL }));
      return;
    }
    const yieldToInteractive = async (signal: AbortSignal) => {
      const marker = process.env.REVIEW_PAUSE_FILE;
      while (marker && existsSync(marker)) await wait(1000, undefined, { signal });
    };
    // An editor may have fixed the live page since the first pass. Investigate
    // the original public text, never mis-score the editor's correction.
    const { matter, page } = JSON.parse(readFileSync(0, "utf8"));
    const digest = createHash("sha256").update(JSON.stringify(page)).digest("hex");
    if (!Number.isSafeInteger(matter) || !page.heading || digest !== process.argv[4])
      throw new Error("Missing or inconsistent trial snapshot");
    const { value, trace } = await withReviewTrace(() => runWithAiRequestContext(
      { job: "worker:investigate_matter", staffStudio: { local } }, () => investigateMatter(db, matter, page, { yieldToInteractive })));
    // The findings describe the page as it was checked. If it reads differently now (a fix, a hand edit, a
    // re-ingest), or can't be read to compare, the worker shows them without adding any to the flags.
    let stale = true;
    try {
      await snapshot.render(new Request(url.href));
      stale = (await snapshot.checkedDigest()) !== digest;
    } catch { /* unreadable now: not shown to be unchanged */ }
    // Proposals only: unrated flags an editor approves, with the report of what was and wasn't looked into.
    // A "missing decision" is shown with the exact entry Fix would add, read here from the cited record.
    const flags = await proposeSteps(db, matter, investigationToFlags(value, page).map(({ pageDigest: _, ...flag }) => flag));
    process.stdout.write(JSON.stringify({
      digest, trace, shadow: value, ai_model: STUDIO_MODEL, stale, flags, report: investigationReport(value, flags),
    }));
    return;
  }
  const db = createClient(endpoint, process.env.SUPABASE_SECRET_KEY!, { auth: { persistSession: false } });
  const { value, trace } = await withReviewTrace(() => runWithAiRequestContext(
    { job: "worker:check_page", staffStudio: { local } }, () => runCheck(db, origin, path)));
  const { page, flags, history, summary, model, guidanceVersion, coverage } = value;
  if (model !== STUDIO_MODEL || !page.heading) throw new Error("Unrecognized review");
  const digest = await snapshot.checkedDigest();
  process.stdout.write(JSON.stringify({
    snapshot: process.argv[3] === "--capture" ?
      JSON.stringify({ page, matter: await matterForPath(db, path) }) : null,
    trace, digest, kind: reviewKind(path), title: page.heading, ai_flags: flags, ai_rated_history: history, ai_page_issue: coverage,
    ai_summary: summary, ai_guidance_version: guidanceVersion, ai_entries: page.entries.length, ai_model: model,
  }));
}

console.log = console.debug = () => {};
main().catch(error => {
  // The worker discards this; a person running the read-only check reads it.
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = error instanceof PageChangedError ? 75 : 1;
});
