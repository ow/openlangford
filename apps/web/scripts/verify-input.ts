/**
 * What the record check would compare for one page, without checking it: the statements, the records behind each,
 * and whether anything would be compared at all. Reads only (GET requests to the tables gold-readonly.ts allows, and
 * the public page with --page), calls no model and writes nothing.
 *
 *   node_modules/.bin/esbuild scripts/verify-input.ts --bundle --platform=node --format=esm --packages=external --outfile=node_modules/.verify-input.mjs '--define:import.meta.env={}'
 *   node node_modules/.verify-input.mjs /properties/2895-west-shore-parkway --page > /tmp/verify-input.json
 *
 * Needs SUPABASE_URL and SUPABASE_SECRET_KEY (what the check worker reads with) or VITE_SUPABASE_PUBLISHABLE_DEFAULT_KEY.
 * --page reads the statements the live page shows; without it, the ones stored on the page's own rows.
 */
import { createClient } from "@supabase/supabase-js";
import { readPage } from "../app/services/page-check.server";
import { claimsAndRecords, notComparedReason, verifyInputState } from "../app/services/page-verify.server";
import { reviewPath } from "../app/services/page-reviews.server";
import { readOnlyFetch } from "./gold-readonly";

async function main() {
  const path = process.argv[2];
  const origin = "https://openlangford.ca";
  if (!path || reviewPath(path) !== path) throw new Error("Give one page path, such as /properties/2895-west-shore-parkway");
  const endpoint = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SECRET_KEY || process.env.VITE_SUPABASE_PUBLISHABLE_DEFAULT_KEY;
  if (!endpoint || !key) throw new Error("Set SUPABASE_URL and a key");
  const db = createClient(endpoint, key, { auth: { persistSession: false }, global: { fetch: readOnlyFetch(endpoint) } });
  let page: ReturnType<typeof readPage> | undefined;
  if (process.argv.includes("--page")) {
    const response = await fetch(new URL(path, origin), { redirect: "error", signal: AbortSignal.timeout(30000), headers: { Accept: "text/html" } });
    if (!response.ok) throw new Error("Could not load the public page.");
    page = readPage(await response.text());
  }
  const supported = verifyInputState(path, null) !== "unsupported_type";
  const input = supported ? await claimsAndRecords(db, path, page) : null;
  const state = verifyInputState(path, input);
  process.stdout.write(JSON.stringify({
    path, state, not_compared_because: notComparedReason(path, state), wrote_nothing: true, model_calls: 0,
    page_entries: page ? page.entries.map((e) => e.key) : null,
    claims: input?.claims ?? [], incomplete: input?.incomplete ?? [], uncovered: input?.uncovered ?? 0,
    contexts: input?.contexts ? Object.fromEntries(input.contexts) : null,
    records: input?.records ?? "",
  }, null, 2) + "\n");
}

main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
