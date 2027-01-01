/** A deliberately narrow transport: no mutation endpoints, no external RPCs or redirects. */
export function readOnlyFetch(databaseUrl: string, base: typeof fetch = fetch, onBlocked: (reason: string) => void = () => {}): typeof fetch {
  function deny(reason: string): never { onBlocked(reason); throw Error(reason); }
  const origin = new URL(databaseUrl).origin;
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== origin || !url.pathname.startsWith("/rest/v1/")) deny("Gold: unexpected network target");
    const safeRpc = new Set(["match_review_examples", "hybrid_search_document_sections", "hybrid_search_motions"]);
    const rpc = url.pathname.match(/^\/rest\/v1\/rpc\/([a-z_]+)$/)?.[1];
    if (!["GET", "HEAD"].includes(request.method) && !(request.method === "POST" && rpc && safeRpc.has(rpc))) {
      deny("Gold: blocked write or unknown RPC");
    }
    const allowed = new Set(["agenda_items", "bylaws", "document_sections", "documents", "extracted_documents", "matter_evidence", "matter_links", "matter_report_mentions", "matters", "meetings", "motions", "municipalities", "page_reviews", "properties", "property_links", "public_reports", "public_report_pages", "review_examples", "review_guidance", "transcript_segments", "sources", "source_links"]);
    if (!rpc && !allowed.has(url.pathname.slice("/rest/v1/".length))) deny("Gold: unknown table");
    if (rpc && !safeRpc.has(rpc)) deny("Gold: unknown RPC");
    return base(request, { redirect: "error" });
  }) as typeof fetch;
}
