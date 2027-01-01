import type { SupabaseClient } from "@supabase/supabase-js";
import { recordsPerYear, type RecordDate } from "../lib/activity-charts";
import { PUBLIC_INPUT, residentOnly } from "../lib/public-input";

/**
 * Properties: one civic address (one lot) and every matter and agenda item that
 * named it. Written by the pipeline's properties stage (property_links).
 */

export type PropertyRef = { id: number; slug: string; address: string; civic_number: string; geo: any };

const MATTER_FIELDS = "id, slug, title, status, category, first_seen, last_seen, plain_english_summary, merged_into, meta";

function visible(matter: any) {
  return matter && !matter.merged_into && !matter.meta?.hidden;
}

/** The properties a matter names, each with the other matters at that lot (newest first). */
export async function getPropertiesForMatter(supabase: SupabaseClient, matterId: number) {
  const { data: own, error } = await supabase.from("property_links").select("property_id").eq("matter_id", matterId).eq("hidden", false);
  if (error || !own?.length) {
    if (error) console.error("Error fetching matter properties:", error);
    return [];
  }
  const propertyIds = [...new Set(own.map((l) => l.property_id))];
  const [{ data: properties }, { data: links }] = await Promise.all([
    supabase.from("properties").select("id, slug, address, civic_number, geo").in("id", propertyIds).eq("hidden", false),
    supabase.from("property_links").select("property_id, matter_id").in("property_id", propertyIds).not("matter_id", "is", null).neq("matter_id", matterId).eq("hidden", false),
  ]);
  const otherIds = [...new Set((links || []).map((l) => l.matter_id as number))];
  const { data: others } = otherIds.length
    ? await supabase.from("matters").select(MATTER_FIELDS).in("id", otherIds)
    : { data: [] as any[] };
  const byId = new Map((others || []).filter(visible).map((m) => [m.id, m]));
  return (properties || [])
    .map((p) => ({
      ...(p as PropertyRef),
      others: [...new Set((links || []).filter((l) => l.property_id === p.id).map((l) => l.matter_id))]
        .map((id) => byId.get(id))
        .filter(Boolean)
        .sort((a: any, b: any) => String(b.last_seen || b.first_seen).localeCompare(String(a.last_seen || a.first_seen))),
    }))
    .sort((a, b) => b.others.length - a.others.length);
}

/** A topic naming more lots than this is a list (tax exemptions, permit parking), not one site's application. */
export const SAME_SITE_MAX_LOTS = 4;

export type SameSiteTopic = { id: number; slug: string | null; title: string; status: string | null; first_seen: string | null;
  last_seen: string | null; meta: any; address: string; when: "earlier" | "later" | "same time" };

/**
 * Other applications for the same site: topics sharing a lot with this one, where neither is a list of many lots.
 * A rezoning and the later rezoning or variance for the same land are separate topics; this is how each points to the
 * other. Earliest first.
 */
export async function sameSiteTopics(supabase: SupabaseClient, matterId: number): Promise<SameSiteTopic[]> {
  const { data: own } = await supabase.from("property_links").select("property_id").eq("matter_id", matterId).eq("hidden", false);
  const lots = [...new Set((own || []).map((l) => l.property_id as number))];
  if (!lots.length || lots.length > SAME_SITE_MAX_LOTS) return [];
  const [{ data: properties }, { data: links }, { data: me }] = await Promise.all([
    supabase.from("properties").select("id, address, civic_number").in("id", lots).eq("hidden", false).neq("civic_number", ""),
    supabase.from("property_links").select("property_id, matter_id").in("property_id", lots).not("matter_id", "is", null).neq("matter_id", matterId).eq("hidden", false),
    supabase.from("matters").select("first_seen, last_seen").eq("id", matterId).maybeSingle(),
  ]);
  const addressOf = new Map((properties || []).map((p) => [p.id as number, p.address as string]));
  const at = new Map<number, string>();
  for (const l of links || []) if (addressOf.has(l.property_id) && !at.has(l.matter_id)) at.set(l.matter_id, addressOf.get(l.property_id)!);
  if (!at.size) return [];
  const ids = [...at.keys()];
  const [{ data: matters }, { data: theirLots }] = await Promise.all([
    supabase.from("matters").select(MATTER_FIELDS).in("id", ids),
    supabase.from("property_links").select("matter_id, property_id").in("matter_id", ids).eq("hidden", false).limit(5000),
  ]);
  const lotCount = new Map<number, Set<number>>();
  for (const l of theirLots || []) lotCount.set(l.matter_id, (lotCount.get(l.matter_id) || new Set()).add(l.property_id));
  const mine = { start: me?.first_seen || "", end: me?.last_seen || me?.first_seen || "" };
  return ((matters || []) as any[])
    .filter((m) => visible(m) && (lotCount.get(m.id)?.size || 0) <= SAME_SITE_MAX_LOTS)
    .map((m) => {
      const end = m.last_seen || m.first_seen || "";
      const when = end && mine.start && end < mine.start ? "earlier" : m.first_seen && mine.end && m.first_seen > mine.end ? "later" : "same time";
      return { id: m.id, slug: m.slug, title: m.meta?.display_title || m.title, status: m.status, first_seen: m.first_seen,
        last_seen: m.last_seen, meta: m.meta, address: at.get(m.id)!, when } as SameSiteTopic;
    })
    .sort((a, b) => String(a.first_seen || "").localeCompare(String(b.first_seen || "")));
}

/** The page an address merged into another now lives at (following earlier merges), or null. */
export async function mergedAddressPath(supabase: SupabaseClient, slug: string): Promise<string | null> {
  let { data: row } = await supabase.from("properties").select("meta").eq("slug", slug).maybeSingle();
  for (let hops = 0; hops < 5 && (row?.meta as any)?.merged_into; hops++) {
    const { data: next } = await supabase.from("properties").select("slug, hidden, meta").eq("id", (row!.meta as any).merged_into).maybeSingle();
    if (!next) return null;
    if (!(next.meta as any)?.merged_into) return next.hidden ? null : propertyPath(next);
    row = next as any;
  }
  return null;
}

/** One property: its matters (newest activity first) and agenda items that named it outside any matter. */
export async function getPropertyBySlug(supabase: SupabaseClient, slug: string) {
  // A hidden lot (a resident's home known only from public input) has no page: same as no lot at all.
  const { data: property, error } = await supabase.from("properties").select("id, slug, address, civic_number, street, geo, meta").eq("slug", slug).eq("hidden", false).maybeSingle();
  if (error) throw error;
  if (!property) return null;
  const { data: links, error: linksError } = await supabase
    .from("property_links")
    .select("agenda_item_id, matter_id, agenda_items(title, category, meetings(meeting_date))")
    .eq("property_id", property.id)
    .eq("hidden", false);
  if (linksError) throw linksError;
  const matterIds = [...new Set((links || []).map((l) => l.matter_id).filter(Boolean))] as number[];
  const looseItemIds = (links || []).filter((l) => !l.matter_id && l.agenda_item_id).map((l) => l.agenda_item_id as number);
  const [{ data: matters, error: mattersError }, { data: items, error: itemsError }, { data: neighbours }] = await Promise.all([
    matterIds.length ? supabase.from("matters").select(MATTER_FIELDS).in("id", matterIds) : Promise.resolve({ data: [] as any[], error: null }),
    looseItemIds.length
      ? supabase
          .from("agenda_items")
          .select("id, title, plain_english_summary, meeting_id, discussion_start_time, discussion_end_time, meetings(id, slug, title, meeting_date, type)")
          .in("id", looseItemIds)
      : Promise.resolve({ data: [] as any[], error: null }),
    // Lots on the same street (a street page lists them all; a lot shows its nearest neighbours).
    supabase.from("properties").select("id, slug, address, civic_number, geo").ilike("street", property.street).neq("civic_number", "").neq("id", property.id).eq("hidden", false).limit(1000),
  ]);
  if (mattersError) throw mattersError;
  if (itemsError) throw itemsError;
  const isStreet = property.civic_number === "";
  const number = parseInt(property.civic_number, 10);
  // How many records each lot on a street page has (its sort order and whether it's listed), how
  // many times it came up in council meetings (shown beside it), and whether it is only a
  // resident's home (named in public input).
  const lotCounts = new Map<number, number>();
  const lotMentions = new Map<number, number>();
  const lotResidentOnly = new Set<number>();
  // Each record is a matter, or an agenda item outside any matter (what the lists on the page show).
  const recordKey = (l: any) => (l.matter_id ? `m${l.matter_id}` : `i${l.agenda_item_id}`);
  // Each mention is one agenda item that named the address (or a matter named only in its title).
  // The per-year chart counts mentions, like the summary's "Mentioned in council meetings N times"
  // and "Mentioned N times" beside each address; a street page adds every lot's.
  const mentionKey = (l: any) => (l.agenda_item_id ? `i${l.agenda_item_id}` : `m${l.matter_id}`);
  const mentionDates: (RecordDate & { matter?: number | null })[] = (links || []).map((l: any) => ({
    key: mentionKey(l), date: l.agenda_items?.meetings?.meeting_date, matter: l.matter_id,
  }));
  if (isStreet && neighbours?.length) {
    const lotIds = neighbours.map((n) => n.id);
    for (let i = 0; i < lotIds.length; i += 300) {
      const { data } = await supabase.from("property_links").select("property_id, matter_id, agenda_item_id, agenda_items(title, category, meetings(meeting_date))").in("property_id", lotIds.slice(i, i + 300)).eq("hidden", false);
      const seen = new Map<number, Set<string>>();
      const mentioned = new Map<number, Set<string>>();
      const byLot = new Map<number, any[]>();
      for (const l of (data || []) as any[]) {
        const set = seen.get(l.property_id) || new Set<string>();
        set.add(recordKey(l));
        mentionDates.push({ key: mentionKey(l), date: l.agenda_items?.meetings?.meeting_date });
        seen.set(l.property_id, set);
        const mentions = mentioned.get(l.property_id) || new Set<string>();
        mentions.add(mentionKey(l));
        mentioned.set(l.property_id, mentions);
        (byLot.get(l.property_id) || byLot.set(l.property_id, []).get(l.property_id)!).push(l);
      }
      for (const [id, set] of seen) lotCounts.set(id, set.size);
      for (const [id, set] of mentioned) lotMentions.set(id, set.size);
      for (const [id, ls] of byLot) if (residentOnly(ls)) lotResidentOnly.add(id);
    }
  }
  const slugOfStreet = property.street.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const streetSlug = isStreet
    ? null
    : (await supabase.from("properties").select("slug").eq("slug", slugOfStreet).maybeSingle()).data?.slug ?? null;
  // Hidden or merged matters drop out; a matter link without a dated agenda item falls back to first_seen.
  const hiddenMatters = new Set((matters || []).filter((m) => !visible(m)).map((m) => `m${m.id}`));
  const dated = new Set(mentionDates.filter((r) => r.date && r.matter).map((r) => `m${r.matter}`));
  for (const m of (matters || []).filter(visible)) if (!dated.has(`m${m.id}`)) mentionDates.push({ key: `m${m.id}`, date: m.first_seen });
  // Links to a hidden or merged matter are not on the page.
  const shownLinks = (links || []).filter((l) => !l.matter_id || !hiddenMatters.has(`m${l.matter_id}`));
  const ownRecords = (matters || []).filter(visible).length + looseItemIds.length;
  /**
   * Kept out of search results (the page still works and links stay): a page with nothing on it,
   * and a lot known only because residents gave it as their home address while speaking or
   * writing to Council (a street made up only of such lots, too). Such lots are normally hidden
   * (properties.hidden, set by refresh_property_privacy) and have no page at all; this covers the
   * moment between new links and the pipeline's refresh.
   */
  const noindex = isStreet
    ? !ownRecords && ![...lotCounts.keys()].some((id) => !lotResidentOnly.has(id))
    : !ownRecords || residentOnly(shownLinks as any[]);
  return {
    noindex,
    isStreet,
    streetSlug,
    activity: recordsPerYear(mentionDates.filter((r) => !(r.matter && hiddenMatters.has(`m${r.matter}`)) && !hiddenMatters.has(r.key))),
    lots: isStreet
      ? (neighbours || [])
          .map((n) => ({ ...n, records: lotCounts.get(n.id) || 0, mentions: lotMentions.get(n.id) || 0 }))
          .sort((a, b) => parseInt(a.civic_number, 10) - parseInt(b.civic_number, 10))
      : [],
    property,
    directItemIds: shownLinks.flatMap(l => l.agenda_item_id ? [l.agenda_item_id] : []),
    matters: (matters || [])
      .filter(visible)
      .sort((a, b) => String(b.last_seen || b.first_seen).localeCompare(String(a.last_seen || a.first_seen))),
    items: (items || []).sort((a: any, b: any) => String(b.meetings?.meeting_date).localeCompare(String(a.meetings?.meeting_date))),
    nearby: isStreet
      ? []
      : await getNearbyMatters(supabase, property, new Set(matterIds), (neighbours || []).sort(
          (a, b) => Math.abs(parseInt(a.civic_number, 10) - number) - Math.abs(parseInt(b.civic_number, 10) - number),
        )),
  };
}

const NEARBY_METRES = 500;

function metres(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const rad = Math.PI / 180;
  const x = (b.lng - a.lng) * rad * Math.cos(((a.lat + b.lat) / 2) * rad);
  const y = (b.lat - a.lat) * rad;
  return Math.round(Math.sqrt(x * x + y * y) * 6371000);
}

/**
 * What else Council has considered around a lot: matters at other lots within NEARBY_METRES, closest
 * first (a matter spanning several lots counts once, at its closest). Lots without a map pin fall back
 * to their neighbours on the same street, by civic number.
 */
async function getNearbyMatters(
  supabase: SupabaseClient,
  property: { id: number; geo: any },
  own: Set<number>,
  sameStreet: { id: number; slug: string; address: string }[],
) {
  let lots: { id: number; slug: string; address: string; distance: number | null }[] = [];
  // Distances only between real pins; a pin shared with other lots is the street, not the lot.
  const exact = (geo: any) => geo?.lat && geo?.lng && geo.precision !== "street";
  if (exact(property.geo)) {
    const all: any[] = [];
    for (let start = 0; ; start += 1000) {
      const { data, error } = await supabase
        .from("properties")
        .select("id, slug, address, geo")
        .neq("civic_number", "")
        .eq("hidden", false)
        .not("geo", "is", null)
        .order("id")
        .range(start, start + 999);
      if (error) {
        console.error("Error fetching nearby properties:", error);
        return [];
      }
      all.push(...(data || []));
      if ((data || []).length < 1000) break;
    }
    lots = all
      .filter((p) => p.id !== property.id && exact(p.geo))
      .map((p) => ({ id: p.id, slug: p.slug, address: p.address, distance: metres(property.geo, p.geo) }))
      .filter((p) => p.distance <= NEARBY_METRES)
      .sort((a, b) => a.distance - b.distance)
      .slice(0, 40);
  } else {
    lots = sameStreet.slice(0, 15).map((p) => ({ ...p, distance: null }));
  }
  if (!lots.length) return [];
  const { data: links } = await supabase
    .from("property_links")
    .select("property_id, matter_id")
    .in("property_id", lots.map((l) => l.id))
    .not("matter_id", "is", null)
    .eq("hidden", false);
  const lotById = new Map(lots.map((l, i) => [l.id, { ...l, rank: i }]));
  const nearest = new Map<number, (typeof lots)[number] & { rank: number }>();
  for (const link of links || []) {
    if (own.has(link.matter_id)) continue;
    const lot = lotById.get(link.property_id)!;
    const known = nearest.get(link.matter_id);
    if (!known || lot.rank < known.rank) nearest.set(link.matter_id, lot);
  }
  if (!nearest.size) return [];
  const { data: matters } = await supabase.from("matters").select(MATTER_FIELDS).in("id", [...nearest.keys()]);
  return (matters || [])
    .filter(visible)
    .map((m) => ({ ...m, lot: nearest.get(m.id)! }))
    .sort((a, b) => a.lot.rank - b.lot.rank || String(b.last_seen || b.first_seen).localeCompare(String(a.last_seen || a.first_seen)))
    .slice(0, 8);
}

export type Pin = { lat: number; lng: number; address: string };

/** A lot's pin when it's trustworthy: geocoded to the lot or its block, not a street fallback. */
export function propertyPin(p: { address: string; civic_number?: string | null; geo: any }): Pin | null {
  const g = p.geo;
  if (!p.civic_number || !g?.lat || !g?.lng || g.precision === "street") return null;
  return { lat: g.lat, lng: g.lng, address: p.address };
}

/**
 * Matter id -> map pins from its properties (BC-geocoded lots), for every matter or just some. Pins
 * agenda items got at ingest were often a street fallback; these replace them wherever a matter has one.
 */
export async function getPropertyPinsByMatter(supabase: SupabaseClient, matterIds?: number[]) {
  const pins = new Map<number, Pin[]>();
  const rows: any[] = [];
  if (matterIds) {
    for (let i = 0; i < matterIds.length; i += 300) {
      const { data, error } = await supabase
        .from("property_links")
        .select("matter_id, properties(address, civic_number, geo, hidden)")
        .in("matter_id", matterIds.slice(i, i + 300))
        .eq("hidden", false);
      if (error) throw error;
      rows.push(...(data || []));
    }
  } else {
    for (let start = 0; ; start += 1000) {
      const { data, error } = await supabase
        .from("property_links")
        .select("matter_id, properties(address, civic_number, geo, hidden)")
        .not("matter_id", "is", null)
        .eq("hidden", false)
        .order("id")
        .range(start, start + 999);
      if (error) throw error;
      rows.push(...(data || []));
      if ((data || []).length < 1000) break;
    }
  }
  for (const row of rows) {
    const pin = row.properties && !(row.properties as any).hidden ? propertyPin(row.properties) : null;
    if (!pin || !row.matter_id) continue;
    const list = pins.get(row.matter_id) || [];
    if (!list.some((p) => p.address === pin.address)) list.push(pin);
    pins.set(row.matter_id, list);
  }
  return pins;
}

/** Agenda item id -> the properties (lots and streets) it names, for linking addresses on meeting pages. */
export async function getPropertiesForItems(supabase: SupabaseClient, itemIds: number[]) {
  const byItem: Record<number, { slug: string; address: string }[]> = {};
  if (!itemIds.length) return byItem;
  const { data, error } = await supabase
    .from("property_links")
    .select("agenda_item_id, properties(slug, address, civic_number, hidden)")
    .in("agenda_item_id", itemIds)
    .eq("hidden", false);
  if (error) {
    console.error("Error fetching item properties:", error);
    return byItem;
  }
  for (const row of data || []) {
    const p = row.properties as any;
    if (!p || p.hidden || row.agenda_item_id == null) continue;
    (byItem[row.agenda_item_id] ||= []).push({ slug: p.slug, address: p.address });
  }
  return byItem;
}

export function propertyPath(property: { slug: string }) {
  return `/properties/${property.slug}`;
}

/** `years`: the years Council considered the address (newest first), for the map's year filter. */
/** `mentions`: how many times the place came up in council meetings (as on its page); `records` decides whether it has a page entry. */
export type PropertyIndexEntry = { slug: string; address: string; records: number; mentions: number; years: number[]; geo: { lat: number; lng: number } | null };
export type RecentPropertyItem = {
  key: string;
  href: string;
  /** What is happening, in plain language (the matter's summary, else the item's). */
  summary: string;
  /** Where it stands ("Rezoning bylaw adopted Sep 21, 2026."), when the matter records it. */
  status: string | null;
  date: string;
  meetingTitle: string;
  properties: { slug: string; address: string }[];
};

// Public input items (lib/public-input.ts) are left out of "recent": their addresses are often residents' homes.

/**
 * Every address and street with at least one visible record (a matter, or an agenda
 * item outside any matter), most records first, plus what Council most recently
 * considered at an address. Records count the same way as the street page's "3 records".
 */
export async function getPropertiesIndex(supabase: SupabaseClient, recentCount = 8) {
  // First page carries the total, the rest are fetched together (the link join is the slow part).
  const pageAll = async <T,>(build: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: any; count?: number | null }>) => {
    const first = await build(0, 999);
    if (first.error) throw first.error;
    const rest = await Promise.all(
      Array.from({ length: Math.max(0, Math.ceil((first.count ?? 0) / 1000) - 1) }, (_, i) => build((i + 1) * 1000, (i + 1) * 1000 + 999)),
    );
    const failed = rest.find((page) => page.error);
    if (failed) throw failed.error;
    return [first, ...rest].flatMap((page) => page.data || []);
  };
  const [properties, links] = await Promise.all([
    pageAll<any>((from, to) => supabase.from("properties").select("id, slug, address, civic_number, street, geo", { count: "exact" }).eq("hidden", false).order("id").range(from, to)),
    pageAll<any>((from, to) =>
      supabase
        .from("property_links")
        .select("id, property_id, matter_id, agenda_item_id, agenda_items(id, title, plain_english_summary, meetings(id, slug, title, meeting_date))", { count: "exact" })
        .eq("hidden", false)
        .order("id")
        .range(from, to),
    ),
  ]);
  const records = new Map<number, Set<string>>();
  const mentions = new Map<number, Set<string>>();
  const years = new Map<number, Set<number>>();
  for (const l of links) {
    const set = records.get(l.property_id) || new Set<string>();
    set.add(l.matter_id ? `m${l.matter_id}` : `i${l.agenda_item_id}`);
    records.set(l.property_id, set);
    const named = mentions.get(l.property_id) || new Set<string>();
    named.add(l.agenda_item_id ? `i${l.agenda_item_id}` : `m${l.matter_id}`);
    mentions.set(l.property_id, named);
    const date = l.agenda_items?.meetings?.meeting_date;
    if (date) years.set(l.property_id, (years.get(l.property_id) || new Set<number>()).add(Number(date.slice(0, 4))));
  }
  // Five decimals is about a metre: plenty for a pin, and a smaller page payload.
  const round = (n: number) => Math.round(n * 1e5) / 1e5;
  const entry = (p: any): PropertyIndexEntry => ({
    slug: p.slug,
    address: p.address,
    records: records.get(p.id)?.size || 0,
    mentions: mentions.get(p.id)?.size || 0,
    years: [...(years.get(p.id) || [])].sort((a, b) => b - a),
    geo: p.geo?.lat != null && p.geo?.lng != null ? { lat: round(p.geo.lat), lng: round(p.geo.lng) } : null,
  });
  const byRecords = (a: PropertyIndexEntry, b: PropertyIndexEntry) => b.mentions - a.mentions || b.records - a.records || a.address.localeCompare(b.address);
  const lotRows = properties.filter((p) => p.civic_number !== "" && records.has(p.id));
  const lots = lotRows.map(entry).sort(byRecords);
  const lotsPerStreet = new Map<string, number>();
  for (const lot of lotRows) lotsPerStreet.set(String(lot.street).toLowerCase(), (lotsPerStreet.get(String(lot.street).toLowerCase()) || 0) + 1);
  const streetRows = properties
    .filter((p) => p.civic_number === "")
    .map((p) => ({ street: String(p.street).toLowerCase(), entry: { ...entry(p), lots: lotsPerStreet.get(String(p.street).toLowerCase()) || 0 } }))
    .filter((s) => s.entry.records > 0 || s.entry.lots > 0);
  const streets = streetRows.map((s) => s.entry).sort((a, b) => a.address.localeCompare(b.address));
  // Every address must be one plain link from /properties: street pages list their lots, so only
  // lots on a street without its own page need listing directly.
  const streetsWithPages = new Set(streetRows.map((s) => s.street));
  const unlisted = lotRows
    .filter((p) => !streetsWithPages.has(String(p.street).toLowerCase()))
    .map((p) => ({ slug: p.slug as string, address: p.address as string }))
    .sort((a, b) => a.address.localeCompare(b.address, "en", { numeric: true }));

  return { lots, streets, unlisted, recent: await recentAtAddresses(supabase, properties, links, recentCount) };
}

/** Latest council activity at an address, one entry per matter (or per item outside a matter). */
async function recentAtAddresses(supabase: SupabaseClient, properties: any[], links: any[], count: number): Promise<RecentPropertyItem[]> {
  const byId = new Map(properties.map((p) => [p.id, p]));
  type Group = { key: string; matterId: number | null; item: any; date: string; properties: { slug: string; address: string }[] };
  const groups = new Map<string, Group>();
  for (const l of links) {
    const item = l.agenda_items;
    const property = byId.get(l.property_id);
    if (!item?.meetings?.meeting_date || !item.meetings.slug || !property || property.civic_number === "" || PUBLIC_INPUT.test(item.title || "")) continue;
    const key = l.matter_id ? `m${l.matter_id}` : `i${item.id}`;
    const group: Group = groups.get(key) || { key, matterId: l.matter_id, item, date: item.meetings.meeting_date, properties: [] };
    // The group speaks for its latest agenda item (a later reading, an adoption).
    if (item.meetings.meeting_date > group.date || (item.meetings.meeting_date === group.date && item.id > group.item.id)) {
      group.item = item;
      group.date = item.meetings.meeting_date;
    }
    if (!group.properties.some((p) => p.slug === property.slug)) group.properties.push({ slug: property.slug, address: property.address });
    groups.set(key, group);
  }
  // Each place once, so one busy development doesn't fill the card.
  const shown = new Set<string>();
  const picked = [...groups.values()]
    .sort((a, b) => b.date.localeCompare(a.date) || b.item.id - a.item.id)
    .filter((group) => {
      if (group.properties.every((p) => shown.has(p.slug))) return false;
      group.properties.forEach((p) => shown.add(p.slug));
      return true;
    })
    .slice(0, count);
  const matterIds = picked.map((g) => g.matterId).filter(Boolean) as number[];
  const { data: matters } = matterIds.length
    ? await supabase.from("matters").select("id, slug, title, plain_english_summary, meta").in("id", matterIds)
    : { data: [] as any[] };
  const matterById = new Map((matters || []).filter(visible).map((m) => [m.id, m]));
  return picked.map((group) => {
    const matter = group.matterId ? matterById.get(group.matterId) : null;
    const meeting = group.item.meetings;
    return {
      key: group.key,
      href: matter ? `/matters/${matter.slug || matter.id}` : `/meetings/${meeting.slug}#item-${group.item.id}`,
      summary: (matter?.plain_english_summary || group.item.plain_english_summary || group.item.title || "").trim(),
      status: matter?.meta?.status_line || (matter ? group.item.plain_english_summary : null) || null,
      date: group.date,
      meetingTitle: meeting.title,
      properties: group.properties,
    };
  });
}
