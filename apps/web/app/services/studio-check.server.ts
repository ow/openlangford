import type { SupabaseClient } from "@supabase/supabase-js";
import { reviewPath } from "./page-reviews.server";

export type StudioCheck = "queued" | "running" | "succeeded" | "failed" | "cancelled";

export type CheckWait = "lead" | "edit" | null;
export async function latestStudioCheck(db: SupabaseClient, path: string) {
  const { data, error } = await db.from("pipeline_jobs").select("status,requested_at,last_error")
    .eq("job_type", "check_page").eq("args->>path", path)
    .order("requested_at", { ascending: false }).order("id", { ascending: false }).limit(1).maybeSingle();
  if (error) throw new Error("Could not read page check status.");
  const status = (data?.status ?? null) as StudioCheck | null;
  let wait: CheckWait = null;
  if (status === "queued" && path.startsWith("/properties/")) {
    const [{ data: property }, { data: review }] = await Promise.all([
      db.from("properties").select("id").eq("slug", path.split("/").at(-1)).maybeSingle(),
      db.from("page_reviews").select("status").eq("path", path).maybeSingle(),
    ]);
    if (review?.status === "fixing") wait = "edit";
    else if (property) {
      const { data: lead } = await db.from("pipeline_jobs").select("id")
        .eq("job_type", "property_lead").eq("args->>property_id", String(property.id))
        .in("status", ["queued", "running"]).limit(1).maybeSingle();
      if (lead) wait = "lead";
    }
  }
  // Never pass unfiltered worker errors to the bar.
  const failure = status === "failed" && ["Address changed while checking", "Review changed while checking"].includes(data?.last_error)
    ? "The page kept changing during its check. The previous review is unchanged; try again." : null;
  return { status, wait, failure };
}

/** Only persist the canonical public path, never authentication or a supplied host.
 * The queued unique index coalesces double taps, including across tabs; a successor survives a running check. */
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
