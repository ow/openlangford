/** Local worker entrypoint, not an HTTP server. Python owns the lease, retries and guarded write. */
import { execFile } from "node:child_process";
import { createClient } from "@supabase/supabase-js";
import { runCheck } from "../app/services/page-check.server";
import { reviewPath, reviewKind } from "../app/services/page-reviews.server";
import { setPageRenderer } from "../app/lib/page-render.server";
import { runWithAiRequestContext } from "../app/services/ai/usage-sink.server";
import { STUDIO_MODEL } from "../app/services/ai/providers/studio.server";
import type { ProviderRequest, ProviderResult } from "../app/services/ai/providers/types";

function local({ model, system, prompt, signal, jsonSchema }: ProviderRequest): Promise<ProviderResult> {
  // Use the same fixed loopback adapter as the pipeline. Never put evidence in argv.
  return new Promise((resolve, reject) => {
    const child = execFile(process.env.PIPELINE_PYTHON!, ["-m", "pipeline.ai.staff_worker"],
      { signal, maxBuffer: 1_000_000, timeout: 575000 }, (error, stdout) => {
        try {
          if (error) throw error;
          const value = JSON.parse(stdout);
          if (!value.text || value.error) throw new Error("No local answer");
          resolve(value);
        } catch { reject(new Error("Local page inference failed")); }
      });
    child.stdin!.on("error", reject);
    child.stdin!.end(JSON.stringify({ model, system, prompt, jsonSchema }));
  });
}

async function main() {
  const path = process.argv[2];
  const origin = "https://openlangford.ca";
  const url = new URL(path, origin);
  if (url.origin !== origin || url.pathname !== path || reviewPath(path) !== path ||
      process.env.STAFF_GLIMMER_MODEL !== STUDIO_MODEL) throw new Error("Invalid page check");
  setPageRenderer((request) => {
    if (request.url !== url.href) throw new Error("Unexpected page URL");
    return fetch(url, { redirect: "error", signal: AbortSignal.timeout(30000), headers: { Accept: "text/html" } });
  });
  const db = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SECRET_KEY!, { auth: { persistSession: false } });
  const { page, flags, history, summary, model, guidanceVersion, coverage } = await runWithAiRequestContext(
    { job: "worker:check_page", staffStudio: { local } }, () => runCheck(db, origin, path));
  if (model !== STUDIO_MODEL || !page.heading) throw new Error("Unrecognized review");
  process.stdout.write(JSON.stringify({
    kind: reviewKind(path), title: page.heading, ai_flags: flags, ai_rated_history: history, ai_page_issue: coverage,
    ai_summary: summary, ai_guidance_version: guidanceVersion, ai_entries: page.entries.length, ai_model: model,
  }));
}

console.log = console.debug = () => {};
main().catch(() => { process.exitCode = 1; });
