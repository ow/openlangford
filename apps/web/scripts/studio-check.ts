import { existsSync, readFileSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { readOnlyFetch } from "./gold-readonly";
/** Local worker entrypoint, not an HTTP server. Python owns the lease, retries and guarded write. */
import { createClient } from "@supabase/supabase-js";
import { runCheck } from "../app/services/page-check.server";
import { reviewPath, reviewKind } from "../app/services/page-reviews.server";
import { setPageRenderer } from "../app/lib/page-render.server";
import { runWithAiRequestContext } from "../app/services/ai/usage-sink.server";
import { STUDIO_MODEL } from "../app/services/ai/providers/studio.server";
import { local } from "./studio-local";
import { withReviewTrace } from "../app/services/review-trace.server";
import { matterForPath } from "../app/services/page-links.server";
import { investigateMatter } from "../app/services/matter-investigator.server";
import { readPage } from "../app/services/page-check.server";
import { createHash } from "node:crypto";

async function main() {
  const path = process.argv[2];
  const origin = "https://openlangford.ca";
  const url = new URL(path, origin);
  if (url.origin !== origin || url.pathname !== path || reviewPath(path) !== path ||
      process.env.STAFF_GLIMMER_MODEL !== STUDIO_MODEL) throw new Error("Invalid page check");
  let digest = "";
  const load = async () => {
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(30000), headers: { Accept: "text/html" } });
    if (!response.ok) throw new Error("Could not load the public page.");
    const html = await response.text();
    // Compare the public review inputs, not cookies, dates in hydration scripts or session nonces.
    const page = readPage(html);
    if (!page.heading) throw new Error("Missing review heading");
    digest = createHash("sha256").update(JSON.stringify(page)).digest("hex");
    return html;
  };
  setPageRenderer(async (request) => {
    if (request.url !== url.href) throw new Error("Unexpected page URL");
    return new Response(await load(), { headers: { "content-type": "text/html" } });
  });
  const endpoint = process.env.SUPABASE_URL!;
  if (process.argv[3] === "--shadow") {
    // The separate investigator process gets only the public RLS key. The parent
    // checks priority without granting the investigator access to private jobs.
    if (process.env.SUPABASE_SECRET_KEY) throw new Error("Shadow must not have staff access");
    const db = createClient(endpoint, process.env.VITE_SUPABASE_PUBLISHABLE_DEFAULT_KEY!, {
      auth: { persistSession: false }, global: { fetch: readOnlyFetch(endpoint) },
    });
    const yieldToInteractive = async (signal: AbortSignal) => {
      const marker = process.env.REVIEW_PAUSE_FILE;
      while (marker && existsSync(marker)) await wait(1000, undefined, { signal });
    };
    // An editor may have fixed the live page since the first pass. Investigate
    // the original public text, never mis-score the editor's correction.
    const { matter, page } = JSON.parse(readFileSync(0, "utf8"));
    digest = createHash("sha256").update(JSON.stringify(page)).digest("hex");
    if (!Number.isSafeInteger(matter) || !page.heading || digest !== process.argv[4])
      throw new Error("Missing or inconsistent trial snapshot");
    const { value, trace } = await withReviewTrace(() => runWithAiRequestContext(
      { job: "worker:investigate_matter", staffStudio: { local } }, () => investigateMatter(db, matter, page, { yieldToInteractive })));
    // Shadow suggestions never flow back through page_reviews or the fix agent.
    process.stdout.write(JSON.stringify({ digest, trace, shadow: value, ai_model: STUDIO_MODEL }));
    return;
  }
  const db = createClient(endpoint, process.env.SUPABASE_SECRET_KEY!, { auth: { persistSession: false } });
  const { value, trace } = await withReviewTrace(() => runWithAiRequestContext(
    { job: "worker:check_page", staffStudio: { local } }, () => runCheck(db, origin, path)));
  const { page, flags, history, summary, model, guidanceVersion, coverage } = value;
  if (model !== STUDIO_MODEL || !page.heading) throw new Error("Unrecognized review");
  process.stdout.write(JSON.stringify({
    snapshot: process.argv[3] === "--capture" ?
      JSON.stringify({ page, matter: await matterForPath(db, path) }) : null,
    trace, digest, kind: reviewKind(path), title: page.heading, ai_flags: flags, ai_rated_history: history, ai_page_issue: coverage,
    ai_summary: summary, ai_guidance_version: guidanceVersion, ai_entries: page.entries.length, ai_model: model,
  }));
}

console.log = console.debug = () => {};
main().catch(() => { process.exitCode = 1; });
