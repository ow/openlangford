import { useLoaderData, Link } from "react-router";
import { adminRead, adminReadOnlyAction, privateAdminHeaders } from "../lib/admin-read.server";
import { getSupabaseAdminClient } from "../lib/supabase.server";
import { recordEvidenceHref } from "../lib/page-review-types";
import { getPageReview, reviewPath } from "../services/page-reviews.server";
import { readRecord } from "../services/record-research.server";

export const action = adminReadOnlyAction;
export const headers = privateAdminHeaders;
export async function loader({ request }: { request: Request }) {
  return adminRead(request, async () => {
    const params = new URL(request.url).searchParams;
    const path = reviewPath(params.get("path"));
    const ref = params.get("ref");
    if (!path || !ref) throw new Response("Not found", { status: 404 });
    const db = getSupabaseAdminClient();
    const review = await getPageReview(db, path);
    // Only refs actually retained in this page's review are eligible, never arbitrary database IDs: a flag's
    // research, each record an investigation finding rests on, and the steps and findings in its report.
    const flagged = review?.ai_flags?.find(f => f.research?.ref === ref)?.research;
    const report = review?.ai_investigation;
    const cited = review?.ai_flags?.flatMap(f => f.research?.sources ?? []).find(s => s.ref === ref)
      ?? report?.timeline?.find(s => s.ref === ref) ?? report?.findings?.flatMap(f => f.sources).find(s => s.ref === ref);
    const research = flagged ?? (cited ? { ref, quote: cited.quote, verified: false } : null);
    if (!research || !recordEvidenceHref(path, research)) throw new Response("Evidence not found", { status: 404 });
    return { path, ref, research, record: await readRecord(db, ref) };
  });
}
export default function Evidence() {
  const { path, ref, research, record } = useLoaderData<typeof loader>();
  return <main className="mx-auto max-w-3xl px-5 py-8">
    <Link to={path} className="text-sm font-medium text-brand-700 underline">Back to reviewed page</Link>
    <h1 className="mt-4 text-2xl font-semibold">Research record</h1>
    <p className="mt-1 text-sm text-zinc-500">{ref} · {research.verified ? "Verified excerpt at check time" : "Unverified research"}</p>
    {research.quote && <blockquote className="my-4 border-l-2 border-brand-500 bg-brand-50 p-3 text-sm whitespace-pre-wrap">{research.quote}</blockquote>}
    <h2 className="mt-6 font-semibold">Current record text</h2>
    <p className="mt-1 text-xs text-zinc-500">The record may have changed since the check.</p>
    <pre className="mt-3 whitespace-pre-wrap break-words font-sans text-sm leading-relaxed">{record}</pre>
  </main>;
}
