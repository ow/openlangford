import type { SupabaseClient } from "@supabase/supabase-js";
import { reviewPath } from "./page-reviews.server";
import type { InvestigationState, PageReview } from "../lib/page-review-types";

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

/** Where a topic's investigation stands. The stored report says "queued" from the moment its check is saved until the
 * Studio saves a result; the job says whether it is waiting, running, or stopped without saving one (a restart, a
 * lost lease). A report that can never arrive is "failed", never left looking as if it were still on its way. */
export async function investigationState(db: SupabaseClient, review: Pick<PageReview, "path" | "ai_investigation"> | null): Promise<InvestigationState | null> {
  const report = review?.ai_investigation;
  if (!report) return null;
  if (report.status !== "queued") return report.status;
  const { data, error } = await db.from("pipeline_jobs").select("status")
    .eq("job_type", "investigate_matter").eq("args->>path", review.path).eq("args->>quick_job", String(report.job))
    .limit(1).maybeSingle();
  if (error) throw new Error("Could not read the investigation's status.");
  return data?.status === "queued" ? "queued" : data?.status === "running" ? "running" : "failed";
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
