import type { SupabaseClient } from "@supabase/supabase-js";
import type { Municipality } from "../lib/types";
import { publicData } from "./public-data-cache.server";
import { unavailable } from "../lib/loader-errors";

// PostgREST connection, schema-cache startup and pool-timeout errors.
const CONNECTION_ERRORS = new Set(["PGRST000", "PGRST001", "PGRST002", "PGRST003"]);

export async function getMunicipality(
  supabase: SupabaseClient,
  slug = "langford",
): Promise<Municipality> {
  // Public row, the same for every visitor; errors (not found) are thrown, never stored.
  return publicData(`municipality:${slug}`, () => loadMunicipality(supabase, slug), () => true, undefined, { shareWithSignedIn: true });
}

async function loadMunicipality(supabase: SupabaseClient, slug: string): Promise<Municipality> {
  const { data, error, status } = await supabase
    .from("municipalities")
    .select(
      "id, slug, name, short_name, province, classification, website_url, rss_url, contact_email, map_center_lat, map_center_lng, ocd_id, meta, created_at, updated_at",
    )
    .eq("slug", slug)
    .single();

  if (error && (CONNECTION_ERRORS.has(error.code) || status === 0 || status === 502 || status === 503 || status === 504)) {
    // Keep provider response text and database details out of reader-facing errors.
    throw unavailable({ operation: "load municipality", status, code: CONNECTION_ERRORS.has(error.code) ? error.code : undefined });
  }
  if (error || !data) {
    throw new Error(`Municipality not found: ${slug}`);
  }

  return data as Municipality;
}
