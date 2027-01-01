import { useEffect, useState } from "react";
import { Link } from "react-router";
import type { QuickMatch } from "../../services/quick-search.server";
import { streetLookup } from "../../lib/street-lookup";

export const MATCH_LABEL: Record<QuickMatch["type"], string> = {
  person: "Person",
  matter: "Matter",
  meeting: "Meeting",
  bylaw: "Bylaw",
  property: "Address",
  street: "Street",
};

// Keep the old result out of the UI even during the debounce window, when
// a visitor could otherwise hit Enter on a stale match.
export function useQuickMatches(query: string, streetOnly = false) {
  const [response, setResponse] = useState<{ url: string; matches: QuickMatch[] } | null>(null);
  const url = query.length >= 2
    ? "/api/quick-search?" + (streetOnly ? "street=" : "q=") + encodeURIComponent(query)
    : "";
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      let matches: QuickMatch[] = [];
      try {
        const res = await fetch(url, { signal: controller.signal });
        if (res.ok) matches = ((await res.json()) as { matches: QuickMatch[] }).matches || [];
      } catch { /* Full search remains available. */ }
      if (!controller.signal.aborted) setResponse({ url, matches });
    }, 150);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [url]);
  return { matches: response?.url === url ? response.matches : [], loading: !!url && response?.url !== url };
}

export function matchHeading(query: string, matches: QuickMatch[]) {
  if (matches[0]?.type !== "street") return "Best matches";
  return streetLookup(query)?.numbered ? "No property page found. Street mentions only:" : "Street mentions";
}

export function AddressMatches({ query, matches }: { query: string; matches: QuickMatch[] }) {
  if (!matches.length) return null;
  return (
    <section className="mt-5 text-left" aria-label="Best matches">
      <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-zinc-500">{matchHeading(query, matches)}</p>
      <ul className="grid gap-2 sm:grid-cols-2">
        {matches.slice(0, 4).map((m) => (
          <li key={m.href}>
            <Link
              to={m.href}
              className={`flex h-full items-start justify-between gap-3 rounded-xl border bg-surface px-4 py-3 transition-colors hover:border-brand-300 ${m.exact ? "border-brand-300 ring-1 ring-brand-100" : "border-zinc-200"}`}
            >
              <span className="min-w-0">
                <span className={`block text-sm font-semibold text-zinc-900 ${m.type === "street" ? "line-clamp-2" : "truncate"}`}>{m.title}</span>
                {m.subtitle && <span className="block text-xs text-zinc-500">{m.subtitle}</span>}
              </span>
              {m.type !== "street" && <span className="shrink-0 text-xs text-zinc-400">{MATCH_LABEL[m.type]}</span>}
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
