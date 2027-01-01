import { AddressMatches, useQuickMatches } from "../components/search/address-matches";
import { addressKey, streetLookup } from "../lib/street-lookup";
import { Link } from "react-router";
import { useMemo, useState } from "react";
import { CalendarClock, MapPin, Search, Signpost } from "lucide-react";
import type { Route } from "./+types/properties";
import { getSupabaseAdminClient } from "../lib/supabase.server";
import { getPropertiesIndex, propertyPath, type PropertyIndexEntry } from "../services/properties";
import { publicData } from "../services/public-data-cache.server";
import { HEAVY_CHANGE_GRACE_SECONDS } from "../services/computed-cache.server";
import { MattersMap } from "../components/matters-map";
import { Input } from "../components/ui/input";
import { PageHeader, PAGE_CONTAINER } from "../components/ui/page-header";
import { SectionHeading } from "../components/ui/section-heading";
import { ogImageUrl } from "../lib/og";
import { pageMeta } from "../lib/page-meta";
import { breadcrumbList, jsonLd } from "../lib/structured-data";
import { cn, formatDate } from "../lib/utils";

const DESCRIPTION = "Look up a Langford address or street to see nearby rezonings, permits, variances and road projects, with a map and links to council records.";
const TOP = 30;
// The map's year control: "All", the most recent years, then everything before them.
const RECENT_YEARS = 6;
const MATCHES = 100;

export const meta: Route.MetaFunction = () => [
  ...pageMeta("Langford Properties and Streets", DESCRIPTION, "/properties", "website", {
    image: ogImageUrl("Properties and streets", { subtitle: "What council decided about addresses across Langford", type: "council" }),
  }),
  jsonLd(breadcrumbList([["Properties", "/properties"]])),
];

export async function loader() {
  // The pipeline's properties stage changes this a few times a day at most.
  return publicData("properties-index:mentions", () => getPropertiesIndex(getSupabaseAdminClient()), (v) => v.lots.length > 0, 3600, { changeGraceSeconds: HEAVY_CHANGE_GRACE_SECONDS, shareWithSignedIn: true });
}

const plural = (n: number, word: string) => `${n.toLocaleString()} ${word}${n === 1 ? "" : word.endsWith("s") ? "es" : "s"}`;

const mentioned = (n: number) => (n === 1 ? "Mentioned once" : `Mentioned ${n.toLocaleString("en-CA")} times`);

function AddressList({ lots }: { lots: PropertyIndexEntry[] }) {
  return (
    <ul className="grid gap-x-6 sm:grid-cols-2">
      {lots.map((lot) => (
        <li key={lot.slug} className="flex items-baseline justify-between gap-3 border-b border-zinc-100 py-2 text-sm">
          <Link to={propertyPath(lot)} className="font-medium text-zinc-800 hover:text-brand-700 hover:underline">
            {lot.address}
          </Link>
          <span className="shrink-0 tabular-nums text-xs text-zinc-500">{mentioned(lot.mentions)}</span>
        </li>
      ))}
    </ul>
  );
}

function RecentlyInCouncil({ recent }: { recent: Route.ComponentProps["loaderData"]["recent"] }) {
  return (
    <section className="rounded-2xl border border-zinc-200 bg-surface p-5 shadow-sm">
      <SectionHeading title="Recently in council" icon={CalendarClock} description="What Council last considered at an address." />
      <ol className="grid gap-x-8 gap-y-5 md:grid-cols-2">
        {recent.map((entry) => (
          <li key={entry.key} className="min-w-0">
            <p className="flex flex-wrap gap-x-2 text-sm font-semibold">
              {entry.properties.slice(0, 3).map((p) => (
                <Link key={p.slug} to={propertyPath(p)} className="text-zinc-900 hover:text-brand-700 hover:underline">
                  {p.address}
                </Link>
              ))}
              {entry.properties.length > 3 && <span className="font-normal text-zinc-500">+{entry.properties.length - 3} more</span>}
            </p>
            <Link to={entry.href} className="group mt-1 block text-sm leading-snug">
              <span className="line-clamp-2 text-zinc-700 group-hover:text-brand-700">{entry.summary}</span>
              <span className="mt-0.5 block text-xs tabular-nums text-zinc-500">
                {entry.status || `${formatDate(entry.date, { year: "numeric", month: "short", day: "numeric" })} · ${entry.meetingTitle}`}
              </span>
            </Link>
          </li>
        ))}
      </ol>
    </section>
  );
}

export default function Properties({ loaderData }: Route.ComponentProps) {
  const { lots, streets, recent } = loaderData;
  const unlisted = loaderData.unlisted || [];
  const [filterText, setFilterText] = useState("");
  const [year, setYear] = useState<"all" | "earlier" | number>("all");
  const yearOptions = useMemo(() => {
    const all = [...new Set(lots.flatMap((lot) => lot.years))].sort((a, b) => b - a);
    return { recent: all.slice(0, RECENT_YEARS), earlier: all.length > RECENT_YEARS ? all[RECENT_YEARS] : null };
  }, [lots]);
  const query = addressKey(filterText);

  const pins = useMemo(
    () =>
      lots
        .filter((lot) => lot.geo)
        .filter((lot) => year === "all" || (year === "earlier" ? lot.years.some((y) => y <= yearOptions.earlier!) : lot.years.includes(year)))
        .map((lot) => ({ id: lot.slug, slug: lot.slug, title: `${lot.address} · ${mentioned(lot.mentions).toLowerCase()}`, locations: [{ ...lot.geo!, address: lot.address }] })),
    [lots, year, yearOptions],
  );
  const matchingLots = useMemo(() => {
    if (!query) return [];
    const numbered = /^\d/.test(query);
    return lots.filter((lot) => {
      const key = addressKey(lot.address);
      return numbered ? key.startsWith(query) : key.includes(query);
    });
  }, [lots, query]);
  const matchingStreets = useMemo(() => (query ? streets.filter((s) => addressKey(s.address).includes(query)) : streets), [streets, query]);

  // This filter was local. Don't send house numbers for the street fallback.
  const street = !matchingLots.length && !matchingStreets.length ? streetLookup(query)?.street : "";
  const { matches, loading } = useQuickMatches(street || "", true);

  return (
    <div className="min-h-screen bg-zinc-50">
      <div className={`${PAGE_CONTAINER} py-12`}>
        <PageHeader
          title="Properties"
          icon={MapPin}
          description={`${plural(lots.length, "address")} and ${plural(streets.length, "street")} that have come up in council meetings. Each page gathers every council decision and mention about that place.`}
          actions={
            <div className="relative w-full md:w-72">
              <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-400" />
              <Input
                placeholder="Find an address or street"
                aria-label="Find an address or street"
                value={filterText}
                onChange={(e) => setFilterText(e.target.value)}
                className="bg-surface pl-9"
              />
            </div>
          }
        />

        <div className="space-y-12">
          {!query && recent.length > 0 && <RecentlyInCouncil recent={recent} />}

          {!query && lots.some((lot) => lot.geo) && (
            <section>
              <div role="tablist" aria-label="Show addresses by year" className="mb-3 inline-flex max-w-full overflow-x-auto rounded-lg border border-zinc-200 bg-surface p-0.5 shadow-xs">
                {(["all", ...yearOptions.recent, ...(yearOptions.earlier ? ["earlier" as const] : [])] as const).map((option) => (
                  <button
                    key={option}
                    type="button"
                    role="tab"
                    aria-selected={year === option}
                    onClick={() => setYear(option)}
                    className={cn(
                      "shrink-0 cursor-pointer rounded-md px-3 py-1.5 text-sm font-medium tabular-nums transition-colors",
                      year === option ? "bg-brand-50 text-brand-800" : "text-zinc-600 hover:bg-zinc-50 hover:text-zinc-900",
                    )}
                  >
                    {option === "all" ? "All" : option === "earlier" ? `${yearOptions.earlier} and earlier` : option}
                  </button>
                ))}
              </div>
              <MattersMap compact tall matters={pins as any} hrefFor={(lot: any) => propertyPath(lot)} linkLabel="View address" />
              <p className="mt-2 text-xs text-zinc-500">
                {plural(pins.length, "address")} with a known location{year === "all" ? "" : year === "earlier" ? ` before ${yearOptions.earlier! + 1}` : ` mentioned in council meetings in ${year}`}.
              </p>
            </section>
          )}

          {(!query || matchingLots.length > 0 || !matchingStreets.length) && <section>
            <SectionHeading title={query ? (matches.length ? "On this street" : "Matching addresses") : "Most discussed addresses"} icon={MapPin} description={query ? undefined : "The addresses mentioned most often in council meetings. Search above to find an address mentioned in council records."} />
            {query && matchingLots.length === 0 ? (
              loading ? <p className="text-sm text-zinc-500">Checking street mentions…</p> :
              matches.length ? <AddressMatches query={query} matches={matches} /> :
              <p className="text-sm text-zinc-500">No property page found for &ldquo;{filterText}&rdquo;. This directory covers addresses that have come up at council.</p>
            ) : (
              <>
                <AddressList lots={(query ? matchingLots : lots).slice(0, query ? MATCHES : TOP)} />
                {query && matchingLots.length > MATCHES && (
                  <p className="mt-3 text-sm text-zinc-500">
                    Showing the {MATCHES} mentioned most often, of {matchingLots.length.toLocaleString()}. Add a house number to narrow it down.
                  </p>
                )}
              </>
            )}
          </section>}

          {matchingStreets.length > 0 && <section>
            <SectionHeading title="Streets" icon={Signpost} description="A street's page lists every address on it that has come up in council meetings, plus decisions about the street itself." />
            <ul className="grid gap-x-6 sm:grid-cols-2 lg:grid-cols-3">
              {matchingStreets.map((street) => (
                <li key={street.slug} className="flex items-baseline justify-between gap-3 border-b border-zinc-100 py-2 text-sm">
                  <Link to={propertyPath(street)} className="font-medium text-zinc-800 hover:text-brand-700 hover:underline">
                    {street.address}
                  </Link>
                  {street.lots > 0 && <span className="shrink-0 tabular-nums text-xs text-zinc-500">{plural(street.lots, "address")}</span>}
                </li>
              ))}
            </ul>
          </section>}

          {!query && unlisted.length > 0 && (
            <section>
              <SectionHeading title="Other addresses" icon={MapPin} description="Addresses on streets without their own page." />
              <ul className="grid gap-x-6 sm:grid-cols-2 lg:grid-cols-3">
                {unlisted.map((lot) => (
                  <li key={lot.slug} className="border-b border-zinc-100 py-2 text-sm">
                    <Link to={propertyPath(lot)} className="font-medium text-zinc-800 hover:text-brand-700 hover:underline">
                      {lot.address}
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
