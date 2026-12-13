/// <reference types="@cloudflare/workers-types" />
import { getSupabaseAdminClient } from "../app/lib/supabase.server";

// When public content last changed (database triggers stamp it, at most once a minute).
// Keep a successful stamp for one minute per isolate. A failed read disables caching
// for that request. An outstanding origin read belongs to the request that started it.
const READ_EVERY_MS = 60_000;
let last: { at: number; value: string } | null = null;

export async function contentVersion(now = Date.now(), read: () => Promise<string | null> = readStamp): Promise<string | null> {
  if (last && now - last.at <= READ_EVERY_MS) return last.value;
  try {
    const value = await read();
    if (value !== null && (!last || now >= last.at)) last = { at: now, value };
    return value;
  } catch {
    return null;
  }
}

async function readStamp(): Promise<string | null> {
  const { data, error } = await getSupabaseAdminClient().from("public_content_version").select("changed_at").eq("id", 1).maybeSingle();
  if (error || !data?.changed_at) return null;
  const changedAt = Date.parse(data.changed_at);
  return Number.isFinite(changedAt) ? String(changedAt) : null;
}

export function resetContentVersionForTests() {
  last = null;
}
