import type { SupabaseClient } from "@supabase/supabase-js";
import { reviewPath } from "./page-reviews.server";

export type StudioCheck = "queued" | "running" | "succeeded" | "failed" | "cancelled";

export async function latestStudioCheck(db: SupabaseClient, path: string) {
  const { data, error } = await db.from("pipeline_jobs").select("status,requested_at")
    .eq("job_type", "check_page").eq("args->>path", path)
    .order("requested_at", { ascending: false }).limit(1).maybeSingle();
  if (error) throw new Error("Could not read page check status.");
  return (data?.status ?? null) as StudioCheck | null;
}

/** Only persist the canonical public path, never authentication or a supplied host.
 * The partial unique index coalesces double taps, including across tabs. */
export async function enqueueStudioCheck(db: SupabaseClient, path: string, user: string | null, priority = 10) {
  if (reviewPath(path) !== path || /[\\\x00-\x1f]/.test(path) ||
      new URL(path, "https://openlangford.ca").pathname !== path) throw new Error("Could not queue this page.");
  const { data: municipality } = await db.from("municipalities").select("id").order("id").limit(1).maybeSingle();
  if (!municipality) throw new Error("Could not identify the municipality.");
  const { error } = await db.from("pipeline_jobs").insert({
    job_type: "check_page", args: { path }, priority, requested_by: user,
    municipality_id: municipality.id, max_attempts: 2,
  });
  if (error && error.code !== "23505") throw new Error("Could not queue the page check.");
}
