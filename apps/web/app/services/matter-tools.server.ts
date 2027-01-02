import type { SupabaseClient } from "@supabase/supabase-js";
import { readRecord, type RecordHit } from "./record-research.server";
import { citedItem } from "./page-links.server";
import { bylawNumbers, decisionsIn, instruments, motionClaims, type AtomicClaim } from "./record-decisions.server";

/** A tool rejected the model's arguments before querying any records. */
export class InvalidSearchArguments extends Error {}
/** The records database did not answer (a statement timeout, a dropped connection): nothing is wrong with the request. */
export class RecordsUnavailable extends Error {}
const unanswered = (error: { code?: string; message?: string }) =>
  error.code === "57014" || /statement timeout|timed? ?out|fetch failed|network|socket|ECONN|bad gateway|service unavailable|gateway time/i.test(error.message ?? "");

const SIZE = 25;
const textLimit = 24000;
/** A spoken figure often sits under a different agenda heading. Only search meetings
 * already on the case file. Plain dates, street numbers and bylaw ids are not figures.
 * At most three indexed SELECTs and four short leads each; never fetch a whole video. */
export function transcriptFigureCalls(text: string, meetingIds: number[]) {
  const scoped = [...new Set(meetingIds.filter((n) => Number.isSafeInteger(n) && n > 0))].slice(0, 100);
  if (!scoped.length) return [];
  const figures = text.matchAll(
    /(?:\$\s*(\d[\d,]*(?:\.\d+)?)|\b(\d+(?:\.\d+)?)\s*(?:%|per\s*cent\b)|\b(\d+\.\d+)\b)/gi,
  );
  const queries = new Set<string>();
  for (const m of figures) {
    const value = (m[1] || m[2] || m[3]).replace(/,/g, "");
    if (/^\d{1,12}(?:\.\d{1,6})?$/.test(value)) queries.add(value);
    if (queries.size === 3) break;
  }
  return [...queries].map((query) => ({
    name: "search",
    args: { query, kinds: ["transcript"], filedMeetings: scoped },
  }));
}
const parseId = (value: unknown, kind: string) => {
  const match = String(value ?? "").match(new RegExp("^" + kind + ":(\\d+)$"));
  if (!match || !Number.isSafeInteger(Number(match[1]))) throw new Error("Expected " + kind + ":<id>");
  return Number(match[1]);
};
function cursor(value: unknown): number {
  const n = Number(value ?? 0);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error("Invalid cursor");
  return n;
}
function date(value: unknown) {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(value).toISOString().slice(0, 10) !== value
  )
    throw new Error("Expected YYYY-MM-DD");
  return value;
}
const one = (v: any) => (Array.isArray(v) ? v[0] : v);
async function result(query: PromiseLike<{ data: any; error: any; count?: number | null }>) {
  let r = await query;
  // A read the database did not answer is asked once more, after a pause: awaiting a query again sends it again.
  if (r.error && unanswered(r.error)) {
    await new Promise((resolve) => setTimeout(resolve, 400));
    r = await query;
  }
  if (r.error) throw unanswered(r.error) ? new RecordsUnavailable(r.error.message) : new Error(r.error.message);
  return r;
}
const meta = (offset: number, len: number, total: number) => ({
  total,
  previous: offset > 0 ? String(Math.max(0, offset - len)) : null,
  next: offset + len < total ? String(offset + len) : null,
});
function pageText(ref: string, text: string, offset: number) {
  const end = Math.min(text.length, offset + textLimit);
  return {
    ref,
    text: text.slice(offset, end),
    total: text.length,
    unit: "characters",
    next: end < text.length ? String(end) : null,
    previous: offset ? String(Math.max(0, offset - textLimit)) : null,
  };
}
// A single imported section can be the entire minutes PDF. Its parent cursor
// advances by section; the section's own stable ref pages by character.
function sectionPage(row?: {
  id: number;
  document_id: number;
  section_title: string | null;
  section_text: string | null;
}) {
  const text = row ? (row.section_title || "") + "\n" + (row.section_text || "") : "";
  return {
    section_ref: row ? "section:" + row.id : null,
    document_ref: row ? "document:" + row.document_id : null,
    text: text.slice(0, textLimit),
    ...(text.length > textLimit
      ? {
          incomplete: true,
          note: "Partial section; read section_ref and follow its character cursors for the full text. The parent next cursor moves to the next section.",
        }
      : {}),
  };
}
export function rankRecordHits(hits: RecordHit[], query: string) {
  const words = query.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const score = (h: RecordHit) => {
    const t = h.title.toLowerCase(),
      p = h.preview.toLowerCase(),
      exact = query.toLowerCase();
    return (
      (t.includes(exact) ? 100 : 0) +
      (p.includes(exact) ? 50 : 0) +
      words.reduce((n, w) => n + (t.includes(w) ? 4 : 0) + (p.includes(w) ? 1 : 0), 0)
    );
  };
  return hits.sort(
    (a, b) => score(b) - score(a) || String(b.date).localeCompare(String(a.date)) || a.ref.localeCompare(b.ref),
  );
}

const kinds = [
  [
    "minutes",
    "document_sections",
    "id,agenda_item_id,section_title,section_text,documents!inner(id,title,category,meeting_id,meetings!inner(meeting_date,municipality_id))",
    "section_text",
    "documents.meetings",
    "documents.meeting_id",
  ],
  [
    "reports",
    "document_sections",
    "id,agenda_item_id,section_title,section_text,documents!inner(id,title,category,meeting_id,meetings!inner(meeting_date,municipality_id))",
    "section_text",
    "documents.meetings",
    "documents.meeting_id",
  ],
  [
    "motions",
    "motions",
    "id,agenda_item_id,text_content,result,meeting_id,meetings!inner(meeting_date,municipality_id)",
    "text_content",
    "meetings",
    "meeting_id",
  ],
  [
    "items",
    "agenda_items",
    "id,matter_id,meeting_id,title,meetings!inner(meeting_date,municipality_id)",
    "title",
    "meetings",
    "meeting_id",
  ],
  [
    "transcript",
    "transcript_segments",
    "id,meeting_id,start_time,end_time,speaker_name,text_content,meetings!inner(meeting_date,municipality_id)",
    "text_content",
    "meetings",
    "meeting_id",
  ],
  [
    "annual_reports",
    "public_report_pages",
    "report_id,page,content,public_reports!inner(title,year,municipality_id)",
    "content",
    "public_reports",
    "",
  ],
  ["bylaws", "bylaws", "id,title,bylaw_number,full_text,municipality_id", "full_text", "", ""],
  ["sources", "sources", "id", "id", "", ""],
] as const;

export async function createMatterTools(db: SupabaseClient, matterId: number) {
  const { data: own } = await result(
    db
      .from("matters")
      .select("id,municipality_id,title,identifier")
      .eq("id", matterId)
      .is("merged_into", null)
      .is("meta->>hidden", null)
      .maybeSingle(),
  );
  if (!own) throw new Error("No matter");
  const municipality = own.municipality_id;
  // The UI cursor advances both lists, but one may have ended several pages
  // earlier. PostgREST rejects range(25,49) on 13 rows with a 416, losing
  // the *other* list as well. These exact counts live only for this case.
  const counts = new Map<string, number>();
  async function pairedPage(key: string, offset: number, query: Parameters<typeof result>[0]) {
    const count = counts.get(key);
    if (offset > 0 && count !== undefined && offset >= count) return { data: [], count };
    const r = await result(query);
    if (typeof r.count === "number") counts.set(key, r.count);
    return r;
  }
  /**
   * A meeting's minutes documents (a handful, found by the meeting's index), asked once. Their sections are then asked
   * for by document. Asked as one query with the document joined in, the database looks the document up for every
   * section of the municipality before it finds this meeting's, and counts them the same way: on the full records,
   * with several lookups at once, that passes the anonymous role's time limit.
   */
  const minuted = new Map<number, Promise<{ id: number; title: string | null; meeting_id: number; category: string | null }[]>>();
  function minutesOf(meeting: number) {
    if (!minuted.has(meeting)) {
      const asked = result(
        db.from("documents").select("id,title,meeting_id,category").eq("meeting_id", meeting).eq("municipality_id", municipality).ilike("category", "%minut%").order("id").limit(50),
      ).then((r) => r.data as { id: number; title: string | null; meeting_id: number; category: string | null }[]);
      minuted.set(meeting, asked);
      asked.catch(() => minuted.delete(meeting));
    }
    return minuted.get(meeting)!;
  }
  function scopedMeetings() {
    return db
      .from("meetings")
      .select("id,title,type,meeting_date,has_minutes,has_transcript", { count: "exact" })
      .eq("municipality_id", municipality);
  }
  async function meetingId(value: unknown, body?: unknown) {
    if (typeof value !== "string" || !value.includes("-")) return parseId(value, "meeting");
    let query = scopedMeetings().eq("meeting_date", date(value));
    if (body) query = query.ilike("title", "%" + String(body).replace(/[\\%_]/g, "\\$&") + "%");
    const { data } = await result(query.limit(2));
    if (data.length !== 1) throw new Error("Ambiguous or unavailable meeting; look up a meeting ref instead");
    return data[0].id;
  }
  const histories = new Map<string, Promise<{ totals: Record<string, number>; ordered: RecordHit[] }>>();
  async function search(args: Record<string, unknown>, history = false) {
    const raw = String((history ? args.identifier : args.query) ?? "").trim();
    if (!raw || raw.length > 250) throw new InvalidSearchArguments("Use a specific search of 1–250 characters");
    const q = history ? raw.replace(/^(bylaws?|file|address|name)\s+(?:(?:no|number)\.?\s*|#\s*)?/i, "") : raw;
    // The history of a bylaw named by its number is the records that print that bylaw ("Bylaw No. 2011", "Bylaw
    // Nos. 2010 and 2011"), read by the record rules. The digits alone are not it: 2011 is also a year in every
    // record of that year, and a history of those would never be read to the end. So the word decides: "Bylaw 2011"
    // is the bylaw, and "2011" on its own stays what it always was, every record holding that number.
    const bylaw = history && /^bylaws?\b/i.test(raw) && /^\d{3,}(?:-\d+)?$/.test(q) ? q : null;
    const subset =
      Array.isArray(args.kinds) && args.kinds.length
        ? args.kinds
        : history
          ? ["minutes", "motions", "items", "bylaws"]
          : kinds.map((k) => k[0]);
    if (!/[\p{L}\p{N}]/u.test(q) || !subset.every((s) => kinds.some((k) => s === k[0])))
      throw new InvalidSearchArguments("Unknown search kind or missing keywords");
    // Internal prefetch only, not an arbitrary meeting selector in the model schema.
    const filed = args.filedMeetings;
    if (
      filed !== undefined &&
      (!Array.isArray(filed) ||
        !filed.length ||
        filed.length > 100 ||
        filed.some((n) => !Number.isSafeInteger(n) || n < 1) ||
        subset.length !== 1 ||
        subset[0] !== "transcript")
    )
      throw new Error("Expected filed transcript meetings");
    const size = filed ? 4 : SIZE;
    const meeting = args.meeting ? await meetingId(args.meeting, args.body) : null;
    const offset = cursor(args.cursor);
    const cap = filed ? size : 200;
    // A history is every record that names the identifier, so its candidates are read to the end, a page of `cap`
    // at a time, and not cut at the first page. Past this many of one kind it is reported incomplete.
    const ceiling = history ? cap * 10 : cap;
    const gather = async () => {
      const hits: RecordHit[] = [];
      const totals: Record<string, number> = {};
      await Promise.all(
        kinds
          .filter((k) => subset.includes(k[0]))
          .map(async ([kind, table, fields, col, rel, meetingCol]) => {
            if (kind === "sources") {
              if (args.meeting) return;
              const words = q.match(/[a-z0-9.-]+/gi) ?? [];
              if (!words.length) return;
              let query = db
                .from("sources")
                .select("id,headline,content_text,quote,happened_on", { count: "exact" })
                .eq("hidden", false)
                .eq("municipality_id", municipality);
              for (const w of words)
                query = query.or("headline.ilike.*" + w + "*,content_text.ilike.*" + w + "*,quote.ilike.*" + w + "*");
              if (args.from) query = query.gte("happened_on", date(args.from));
              if (args.to) query = query.lte("happened_on", date(args.to));
              const r = await result(query.order("id").range(0, cap - 1));
              totals[kind] = r.count ?? r.data.length;
              hits.push(
                ...r.data.map((s: any) => ({
                  ref: "source:" + s.id,
                  kind,
                  date: s.happened_on,
                  title: s.headline,
                  preview: String(s.quote ?? s.content_text ?? "").slice(0, 500),
                })),
              );
              return;
            }
            if (args.meeting && !meetingCol) return;
            if ((args.from || args.to) && !meetingCol) return;
            // Built again for each page of candidates: a query builder is not reused.
            const page = (from: number) => {
              // Counted once, on the first page.
              let query: any = db
                .from(table as string)
                .select(fields as string, from ? {} : { count: "exact" })
                .eq(rel ? rel + ".municipality_id" : "municipality_id", municipality);
              if (kind === "minutes") query = query.ilike("documents.category", "%minut%");
              if (kind === "reports") query = query.not("documents.category", "ilike", "%minut%");
              if (meeting) query = query.eq(meetingCol, meeting);
              if (filed) query = query.in("meeting_id", filed);
              if (args.from) query = query.gte(rel + ".meeting_date", date(args.from));
              if (args.to) query = query.lte(rel + ".meeting_date", date(args.to));
              // Identifier search preserves punctuation; literal ILIKE uses escaped wildcards.
              const pattern = "%" + q.replace(/[\\%_]/g, "\\$&") + "%";
              if (kind === "bylaws") query = /^\d+$/.test(q) ? query.eq("bylaw_number", q) : query.ilike("title", pattern);
              // A record that prints "Bylaw No. N" holds both words, so asking for both loses none of them.
              else query = query.textSearch("text_search", bylaw ? "bylaw " + q : q, { type: "plain", config: "english" });
              return result((kind === "annual_reports" ? query.order("report_id").order("page") : query.order("id")).range(from, from + cap - 1));
            };
            const r = await page(0);
            totals[kind] = r.count ?? r.data.length;
            const candidates = [...(r.data as any[])];
            while (candidates.length < Math.min(totals[kind], ceiling)) {
              const more = await page(candidates.length);
              if (!more.data.length) break;
              candidates.push(...(more.data as any[]));
            }
            for (const row of candidates) {
              const doc = one(row.documents),
                m = one(doc?.meetings ?? row.meetings);
              const report = one(row.public_reports);
              const value = String(row[col] ?? "");
              // Exact numeric/file boundaries for identifier matches within a record.
              if (
                history &&
                (bylaw
                  ? kind !== "bylaws" && !bylawNumbers([row.section_title, row.title, value].join(" ")).numbers.has(bylaw)
                  : !new RegExp(
                      "(^|[^a-z0-9])" + q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+") + "($|[^a-z0-9])",
                      "i",
                    ).test([row.section_title, row.title, value, row.bylaw_number].join(" ")))
              )
                continue;
              const at = Math.max(0, value.toLowerCase().indexOf(q.toLowerCase()) - 100);
              const ref =
                kind === "minutes" || kind === "reports"
                  ? "section:" + row.id
                  : kind === "motions"
                    ? "motion:" + row.id
                    : kind === "items"
                      ? "item:" + row.id
                      : kind === "transcript"
                        ? "transcript:" + row.meeting_id + ":" + row.start_time
                        : kind === "annual_reports"
                          ? "report:" + row.report_id + ":" + row.page
                          : "bylaw:" + row.id;
              hits.push({
                ref,
                kind,
                date: m?.meeting_date ?? (report?.year ? String(report.year) : null),
                title: row.title ?? row.section_title ?? doc?.title ?? report?.title ?? row.result ?? kind,
                preview: value.slice(at, at + (history ? 500 : 240)),
                ...(history && args.includeMotionText === true && kind === "motions"
                  ? { motionText: value, result: row.result }
                  : {}),
                ...(doc?.id ? { document_ref: "document:" + doc.id } : {}),
                ...{
                  meeting: row.meeting_id
                    ? "meeting:" + row.meeting_id
                    : doc?.meeting_id
                      ? "meeting:" + doc.meeting_id
                      : null,
                  topic: row.matter_id ? "topic:" + row.matter_id : null,
                  item: row.agenda_item_id ? "item:" + row.agenda_item_id : null,
                },
              });
            }
          }),
      );
      return {
        totals,
        ordered: history
          ? hits.sort((a, b) => String(a.date).localeCompare(String(b.date)) || a.ref.localeCompare(b.ref))
          : rankRecordHits(hits, q),
      };
    };
    // A history is read once and then paged: a later page is cut from the same list, not gathered again.
    const listed = history ? JSON.stringify([raw, subset, meeting, args.from ?? null, args.to ?? null, args.includeMotionText === true]) : null;
    if (listed && !histories.has(listed)) {
      const work = gather();
      histories.set(listed, work);
      work.catch(() => histories.delete(listed));
    }
    const { ordered, totals } = await (listed ? histories.get(listed)! : gather());
    return {
      rows: ordered.slice(offset, offset + size),
      ...meta(offset, size, ordered.length),
      totals,
      totalCandidates: Object.values(totals).reduce((a, b) => a + b, 0),
      incomplete: Object.values(totals).some((n) => n > ceiling),
      note: filed
        ? "Transcript leads in linked meetings only; read the discussion before drawing conclusions. Speaker names are automatic, not proof of identity."
        : history
          ? "Totals are server candidates; every candidate was read for the identifier, up to 2,000 of one kind. Narrow by meeting or date if incomplete. Matches are leads, not established identity." +
            (/^\d+$/.test(raw) ? ` A number on its own also matches years, amounts and addresses: for a bylaw ask history for "Bylaw ${raw}".` : "")
          : "Totals are server candidates; ranking applies to up to 200 candidates per kind. Narrow by meeting/date/identifier if incomplete. Matches are leads, not established identity.",
    };
  }
  /**
   * The steps the minutes and motions record for one bylaw or file, read by rule (record-decisions.server.ts):
   * readings, adoption, a permit issued, and proposals kept apart from decisions. Each row is one claim with
   * its own quote and the record it is in. Rows are leads to read and cite: a row filed under another topic is
   * not moved here, and an empty result only means these rules found nothing in the records searched.
   */
  async function decisions(args: Record<string, unknown>) {
    const named = instruments(String(args.identifier ?? ""));
    if (named.length !== 1) throw new Error("Give one bylaw or file, such as Bylaw 2074 or TUP 19-0007");
    const instrument = named[0];
    const offset = cursor(args.cursor);
    // Both words for a bylaw: its number alone is also a year, and the first 200 records of that year would crowd
    // out the ones that name the bylaw. Every record the rules read a decision from prints "Bylaw" before the number.
    const term = instrument.startsWith("Bylaw ") ? "bylaw " + instrument.slice(6) : instrument.replace(" ", "");
    const cap = 200;
    const [motions, sections] = await Promise.all([
      result(
        db
          .from("motions")
          .select("id,agenda_item_id,text_content,result,meeting_id,meetings!inner(meeting_date,municipality_id),agenda_items(matter_id,title)", { count: "exact" })
          .eq("meetings.municipality_id", municipality)
          .textSearch("text_search", term, { type: "plain", config: "english" })
          .order("id")
          .range(0, cap - 1),
      ),
      result(
        db
          .from("document_sections")
          .select("id,agenda_item_id,section_text,documents!inner(id,category,meeting_id,meetings!inner(meeting_date,municipality_id))", { count: "exact" })
          .eq("documents.meetings.municipality_id", municipality)
          .ilike("documents.category", "%minut%")
          .textSearch("text_search", term, { type: "plain", config: "english" })
          .order("id")
          .range(0, cap - 1),
      ),
    ]);
    const row = (claim: AtomicClaim, at: { ref: string; date: string | null; meeting: number | null }) => ({
      ref: at.ref,
      date: at.date,
      meeting: at.meeting ? "meeting:" + at.meeting : null,
      kind: claim.kind,
      proposes: claim.proposes,
      stages: claim.stages,
      result: claim.result,
      // A carried, unconditional step. False for a proposal, a condition, a defeat, a conditional step, or a step
      // the minutes contradict. Kind "consent" is Council consenting to another body's bylaw: never its adoption.
      decided: claim.decided,
      conditional: claim.conditional,
      // Set when the heading the minutes print over the motion names a different stage. Not proof of either.
      conflict: claim.conflict,
      // Other dates the records show a clean adoption of the same bylaw on. Not empty means the date is unsettled.
      other_adoption_dates: [] as string[],
      quote: claim.quote,
    });
    const rows: (ReturnType<typeof row> & { item: string | null; topic: string | null; filed_under_this_topic: boolean })[] = [];
    for (const m of motions.data as any[]) {
      const topic = one(m.agenda_items)?.matter_id ?? null;
      // Read under the item's title, which prints the stage the motion's own words leave out.
      for (const claim of motionClaims(m.text_content, m.result, one(m.agenda_items)?.title))
        if (claim.instruments.includes(instrument))
          rows.push({
            ...row(claim, { ref: "motion:" + m.id, date: one(m.meetings)?.meeting_date ?? null, meeting: m.meeting_id }),
            item: m.agenda_item_id ? "item:" + m.agenda_item_id : null,
            topic: topic ? "topic:" + topic : null,
            filed_under_this_topic: topic === matterId,
          });
    }
    for (const s of sections.data as any[]) {
      const doc = one(s.documents);
      for (const claim of decisionsIn(s.section_text ?? "", instrument))
        rows.push({
          ...row(claim, { ref: "section:" + s.id, date: one(doc?.meetings)?.meeting_date ?? null, meeting: doc?.meeting_id ?? null }),
          item: s.agenda_item_id ? "item:" + s.agenda_item_id : null,
          topic: null,
          filed_under_this_topic: false,
        });
    }
    rows.sort((a, b) => String(a.date).localeCompare(String(b.date)) || a.ref.localeCompare(b.ref));
    // One step recorded twice at a meeting (a motion row and the minutes) is one decision: when a heading
    // contradicts either record of it, neither is proof.
    for (const contested of rows.filter((r) => r.conflict))
      for (const r of rows)
        if (!r.conflict && r.meeting === contested.meeting && r.kind === contested.kind) {
          r.conflict = `${contested.conflict} (${contested.ref}, the same step at the same meeting)`;
          r.decided = false;
        }
    // A bylaw is adopted once. Clean adoptions on more than one date are listed on each row and left for a person.
    const adoptedOn = [...new Set(rows.filter((r) => r.kind === "adopted" && r.decided && r.date).map((r) => r.date!))];
    for (const r of rows) if (r.kind === "adopted" && r.decided) r.other_adoption_dates = adoptedOn.filter((d) => d !== r.date);
    const totals = { motions: motions.count ?? motions.data.length, minutes: sections.count ?? sections.data.length };
    return {
      instrument,
      rows: rows.slice(offset, offset + SIZE),
      ...meta(offset, SIZE, rows.length),
      totals,
      incomplete: totals.motions > cap || totals.minutes > cap,
      note: "Read by rule from the records listed; each row is one claim with its own quote. Read the ref and cite the record, not this row. A proposal (consider, recommend, direct staff) is not the step it proposes. Kind consent is Council consenting to another body's bylaw, never Council adopting it. A row with a conflict is a record that disagrees with itself and proves neither step. An adopted row with other_adoption_dates has more than one adoption date in the records: the date is not settled by either row. This is not a complete history: nothing here is not evidence that nothing happened.",
    };
  }

  /**
   * Other topics on the same lot as this one, and on lots whose address differs only in street type
   * ("Millstream Avenue" / "Millstream Road"), which may be another spelling or a different street. Where, never
   * what: separate applications share a lot all the time, so nothing here links or transfers a decision.
   */
  async function site(args: Record<string, unknown>) {
    const id = parseId(args.topic ?? "topic:" + matterId, "topic");
    const visibleTopics = async (ids: number[]) =>
      ids.length
        ? (
            await result(
              db
                .from("matters")
                .select("id,title,identifier,first_seen,last_seen")
                .in("id", ids)
                .eq("municipality_id", municipality)
                .is("merged_into", null)
                .is("meta->>hidden", null),
            )
          ).data
        : [];
    if (!(await visibleTopics([id])).length) throw new Error("No such public topic");
    const own = await result(
      db.from("property_links").select("property_id").eq("matter_id", id).eq("hidden", false).order("id").range(0, 49),
    );
    const lotIds = [...new Set((own.data as any[]).map((l) => l.property_id))];
    if (!lotIds.length)
      return { ref: "topic:" + id, rows: [], lots: [], note: "No address is linked to this topic. That is not evidence about its site." };
    const lots = (
      await result(db.from("properties").select("id,address,civic_number,street").in("id", lotIds).eq("municipality_id", municipality))
    ).data as any[];
    const typed = (street: string) => {
      const words = String(street || "").trim().split(/\s+/);
      return { name: words.slice(0, -1).join(" ") || words.join(" "), type: words.length > 1 ? words[words.length - 1] : "" };
    };
    const variants: any[] = [];
    for (const lot of lots.filter((l) => l.civic_number)) {
      const { name } = typed(lot.street);
      const r = await result(
        db
          .from("properties")
          .select("id,address,civic_number,street")
          .eq("municipality_id", municipality)
          .eq("civic_number", lot.civic_number)
          .ilike("street", name.replace(/[\\%_]/g, "\\$&") + " %")
          .neq("id", lot.id)
          .order("id")
          .range(0, 9),
      );
      // Same number and street name, exactly one more word: the street type.
      for (const v of r.data as any[]) if (typed(v.street).name.toLowerCase() === name.toLowerCase()) variants.push(v);
    }
    const all = [...lots, ...variants.filter((v) => !lotIds.includes(v.id))];
    const links = (
      await result(
        db.from("property_links").select("property_id,matter_id").in("property_id", all.map((l) => l.id)).eq("hidden", false).not("matter_id", "is", null).order("id").range(0, 499),
      )
    ).data as any[];
    const topics = await visibleTopics([...new Set(links.map((l) => l.matter_id as number))].filter((t) => t !== id));
    const rows = topics
      .map((t: any) => {
        const on = all.filter((l) => links.some((k) => k.property_id === l.id && k.matter_id === t.id));
        return {
          ref: "topic:" + t.id,
          title: t.title,
          identifier: t.identifier,
          first_seen: t.first_seen,
          last_seen: t.last_seen,
          addresses: on.map((l) => l.address),
          relation: on.some((l) => lotIds.includes(l.id)) ? "same_lot" : "address_differs_in_street_type",
        };
      })
      .sort((a: any, b: any) => String(a.first_seen).localeCompare(String(b.first_seen)) || a.ref.localeCompare(b.ref));
    return {
      ref: "topic:" + id,
      lots: lots.map((l) => l.address),
      rows,
      total: rows.length,
      note: "Where, not what. Topics on one lot are usually separate applications: do not give one topic's decision to another unless a record names that application or its bylaw. An address that differs only in street type may be another spelling or a different street; that is unconfirmed.",
    };
  }

  return {
    async call(name: string, args: Record<string, unknown>) {
      const offset = cursor(args.cursor);
      if (name === "search" || name === "history") return { tool: name, ...(await search(args, name === "history")) };
      if (name === "meetings") {
        let query = scopedMeetings().gte("meeting_date", date(args.from)).lte("meeting_date", date(args.to));
        if (args.body) query = query.ilike("title", "%" + String(args.body).replace(/[\\%_]/g, "\\$&") + "%");
        const r = await result(
          query
            .order("meeting_date")
            .order("id")
            .range(offset, offset + SIZE - 1),
        );
        return {
          tool: name,
          rows: r.data.map((m: any) => ({ ...m, ref: "meeting:" + m.id })),
          ...meta(offset, SIZE, r.count ?? r.data.length),
        };
      }
      if (name === "topic") {
        const id = parseId(args.topic ?? "topic:" + matterId, "topic");
        const { data: t } = await result(
          db
            .from("matters")
            .select("id,title,identifier,first_seen,last_seen,bylaw_id")
            .eq("id", id)
            .eq("municipality_id", municipality)
            .is("merged_into", null)
            .is("meta->>hidden", null)
            .maybeSingle(),
        );
        if (!t) throw new Error("No such public topic");
        const [items, links] = await Promise.all([
          pairedPage(
            "topic-items:" + id,
            offset,
            db
              .from("agenda_items")
              .select("id,meeting_id,title,meetings!inner(meeting_date,title)", { count: "exact" })
              .eq("matter_id", id)
              .eq("meetings.municipality_id", municipality)
              .order("id")
              .range(offset, offset + SIZE - 1),
          ),
          pairedPage(
            "topic-links:" + id,
            offset,
            db
              .from("matter_links")
              .select("agenda_item_id,related_matter_id,kind", { count: "exact" })
              .eq("matter_id", id)
              .eq("hidden", false)
              .order("id")
              .range(offset, offset + SIZE - 1),
          ),
        ]);
        return {
          tool: name,
          ref: "topic:" + id,
          topic: t,
          bylaw_ref: t.bylaw_id ? "bylaw:" + t.bylaw_id : null,
          rows: items.data.map((i: any) => ({
            ...i,
            ref: "item:" + i.id,
            meeting: "meeting:" + i.meeting_id,
            date: one(i.meetings)?.meeting_date,
          })),
          links: links.data.map((l: any) => ({
            ...l,
            ref: l.agenda_item_id ? "item:" + l.agenda_item_id : "topic:" + l.related_matter_id,
          })),
          totals: { items: items.count, links: links.count },
          ...meta(offset, SIZE, Math.max(items.count ?? 0, links.count ?? 0)),
        };
      }
      if (name === "meeting_outline") {
        const id = await meetingId(args.meeting, args.body);
        const { data: m } = await result(scopedMeetings().eq("id", id).maybeSingle());
        if (!m) throw new Error("Meeting not found");
        const unfiledSections = async () => {
          const counted = counts.get("meeting-sections:" + id);
          if (offset > 0 && counted !== undefined && offset >= counted) return { data: [], count: counted };
          const minutes = await minutesOf(id);
          if (!minutes.length) return { data: [], count: 0 };
          const r = await pairedPage(
            "meeting-sections:" + id,
            offset,
            db
              .from("document_sections")
              .select("id,document_id,section_title", { count: "exact" })
              .in("document_id", minutes.map((d) => d.id))
              .eq("municipality_id", municipality)
              .is("agenda_item_id", null)
              .order("document_id")
              .order("section_order")
              .order("id")
              .range(offset, offset + SIZE - 1),
          );
          const byId = new Map(minutes.map((d) => [d.id, { title: d.title, meeting_id: d.meeting_id, category: d.category }]));
          return { ...r, data: r.data.map((section: any) => ({ ...section, documents: byId.get(section.document_id) })) };
        };
        const [items, sections] = await Promise.all([
          pairedPage(
            "meeting-items:" + id,
            offset,
            db
              .from("agenda_items")
              .select("id,item_order,title,matter_id,motions(count)", { count: "exact" })
              .eq("meeting_id", id)
              .order("item_order")
              .order("id")
              .range(offset, offset + SIZE - 1),
          ),
          unfiledSections(),
        ]);
        return {
          tool: name,
          ref: "meeting:" + id,
          minutes_ref: "minutes:" + id,
          meeting: m,
          rows: items.data.map((i: any) => ({
            ...i,
            ref: "item:" + i.id,
            topic: i.matter_id ? "topic:" + i.matter_id : null,
          })),
          unattached: sections.data.map((s: any) => ({
            ...s,
            ref: "section:" + s.id,
            document_ref: "document:" + s.document_id,
          })),
          totals: { items: items.count, unattached: sections.count },
          ...meta(offset, SIZE, Math.max(items.count ?? 0, sections.count ?? 0)),
        };
      }
      if (name === "decisions") return { tool: name, ...(await decisions(args)) };
      if (name === "site") return { tool: name, ...(await site(args)) };
      if (name === "cited_item") {
        // Not offered to the model. The investigator asks it of a quote it has verified: which agenda item the
        // quoted decision is recorded under, proven from the meeting's motions and never taken from the filing alone.
        try {
          const { item, proof } = await citedItem(db, matterId, String(args.ref ?? ""), typeof args.quote === "string" ? args.quote : null);
          return { tool: name, item: "item:" + item, proof };
        } catch (error) {
          return { tool: name, item: null, unsure: error instanceof Error ? error.message : "the item could not be worked out" };
        }
      }
      if (name === "read") {
        const ref = String(args.ref ?? "");
        if (
          args.part &&
          (!ref.startsWith("item:") || !["motions", "minutes", "reports", "transcript"].includes(String(args.part)))
        )
          throw new Error("Invalid item part");
        if (ref.startsWith("bylaw:")) {
          // The legacy compact bylaw reader cuts the original at 6,000 characters. Investigators
          // must be able to follow the cursor right through the dates and signatures at the end.
          const { data: b } = await result(
            db
              .from("bylaws")
              .select("id,title,bylaw_number,full_text")
              .eq("municipality_id", municipality)
              .eq("id", parseId(ref, "bylaw"))
              .maybeSingle(),
          );
          if (!b) throw new Error("Bylaw outside public civic scope");
          return { tool: name, title: b.title, number: b.bylaw_number, ...pageText(ref, b.full_text ?? "", offset) };
        }
        if (
          !/^(?:item|motion|section|minutes|document|bylaw|source):\d+$|^report:\d+:\d+$|^transcript:\d+(?::\d+(?:\.\d+)?|@\d+(?:\.\d+)?-\d+(?:\.\d+)?)$/.test(
            ref,
          )
        )
          throw new Error("Invalid record ref");
        let text = "";
        if (ref.startsWith("minutes:") || ref.startsWith("document:")) {
          const id = Number(ref.split(":")[1]);
          // A meeting's minutes are read by their documents (minutesOf), never by a join the database has to walk.
          const minutes = ref.startsWith("minutes:") ? (await minutesOf(id)).map((d) => d.id) : null;
          if (minutes && !minutes.length) return { tool: name, ref, ...sectionPage(undefined), ...meta(offset, 1, 0), unit: "sections" };
          let q = db
            .from("document_sections")
            .select("id,document_id,section_title,section_text,documents!inner(title,meeting_id,category)", {
              count: "exact",
            })
            .eq("municipality_id", municipality);
          q = minutes ? q.in("document_id", minutes) : q.eq("document_id", id);
          const r = await result(q.order("document_id").order("section_order").order("id").range(offset, offset));
          return {
            tool: name,
            ref,
            ...sectionPage(r.data[0]),
            ...meta(offset, 1, r.count ?? 0),
            unit: "sections",
          };
        }
        if (ref.startsWith("transcript:") && ref.includes("@")) {
          const [mid, start, end] = ref.match(/\d+(?:\.\d+)?/g)!.map(Number);
          if (!(await result(scopedMeetings().eq("id", mid).maybeSingle())).data)
            throw new Error("Meeting outside public civic scope");
          if (end <= start || end - start > 21600) throw new Error("Invalid transcript window");
          const r = await result(
            db
              .from("transcript_segments")
              .select("start_time,end_time,speaker_name,text_content", { count: "exact" })
              .eq("meeting_id", mid)
              .gte("start_time", start)
              .lte("start_time", end)
              .order("start_time")
              .order("id")
              .range(offset, offset + SIZE - 1),
          );
          return {
            tool: name,
            ref,
            note: "Speaker names are automatic; verify identity separately. Speech is not a formal vote.",
            text: r.data.map((s: any) => s.start_time + " " + s.speaker_name + ": " + s.text_content).join("\n"),
            ...meta(offset, SIZE, r.count ?? 0),
            unit: "segments",
          };
        }
        // Legacy ref reader returns whole record; character paging retains every byte.
        const [kind, id] = ref.split(":");
        const table =
          kind === "item"
            ? "agenda_items"
            : kind === "motion"
              ? "motions"
              : kind === "section"
                ? "document_sections"
                : kind === "report"
                  ? "public_reports"
                  : kind === "bylaw"
                    ? "bylaws"
                    : kind === "source"
                      ? "sources"
                      : "meetings";
        const relation = kind === "item" || kind === "motion" ? "meetings!inner(municipality_id)" : "municipality_id";
        let scope = db
          .from(table)
          .select("id," + relation)
          .eq("id", Number(id))
          .eq(kind === "item" || kind === "motion" ? "meetings.municipality_id" : "municipality_id", municipality);
        if (kind === "source") scope = scope.eq("hidden", false);
        if (!(await result(scope.maybeSingle())).data) throw new Error("Record outside public civic scope");
        if (kind === "item") {
          const { data: i } = await result(
            db
              .from("agenda_items")
              .select(
                "meeting_id,item_order,title,discussion_start_time,discussion_end_time,meetings!inner(meeting_date,title),motions(id)",
              )
              .eq("id", Number(id))
              .eq("meetings.municipality_id", municipality)
              .single(),
          );
          const heading = {
            meeting: "meeting:" + i.meeting_id,
            title: i.title,
            date: one(i.meetings)?.meeting_date,
            body: one(i.meetings)?.title,
            motions: i.motions?.map((m: any) => ({ ref: "motion:" + m.id })),
            transcript_ref:
              i.discussion_start_time != null ? "transcript:" + i.meeting_id + ":" + i.discussion_start_time : null,
            transcript_window_ref:
              i.discussion_start_time != null && i.discussion_end_time > i.discussion_start_time
                ? "transcript:" + i.meeting_id + "@" + i.discussion_start_time + "-" + i.discussion_end_time
                : null,
          };
          const [before, after] = await Promise.all([
            result(
              db
                .from("agenda_items")
                .select("id")
                .eq("meeting_id", i.meeting_id)
                .lt("item_order", i.item_order)
                .order("item_order", { ascending: false })
                .limit(1),
            ),
            result(
              db
                .from("agenda_items")
                .select("id")
                .eq("meeting_id", i.meeting_id)
                .gt("item_order", i.item_order)
                .order("item_order")
                .limit(1),
            ),
          ]);
          if (args.part === "motions") {
            const r = await result(
              db.from("motions").select("id,text_content,result").eq("agenda_item_id", Number(id)).order("id"),
            );
            text = r.data
              .map(
                (m: any) =>
                  "MOTION motion:" + m.id + ": " + m.text_content + " | RESULT: " + (m.result || "not recorded"),
              )
              .join("\n");
          } else if (args.part === "minutes" || args.part === "reports") {
            let q = db
              .from("document_sections")
              .select("id,document_id,section_title,section_text,documents!inner(category)", { count: "exact" })
              .eq("agenda_item_id", Number(id));
            q =
              args.part === "minutes"
                ? q.ilike("documents.category", "%minut%")
                : q.not("documents.category", "ilike", "%minut%");
            const r = await result(
              q
                .eq("municipality_id", municipality)
                .order("document_id")
                .order("section_order")
                .order("id")
                .range(offset, offset),
            );
            return {
              tool: name,
              ref,
              ...heading,
              ...sectionPage(r.data[0]),
              ...meta(offset, 1, r.count ?? 0),
              unit: "sections",
              before: before.data[0] ? "item:" + before.data[0].id : null,
              after: after.data[0] ? "item:" + after.data[0].id : null,
            };
          } else if (args.part === "transcript") {
            text = heading.transcript_ref ? await readRecord(db, heading.transcript_ref) : "";
          } else text = await readRecord(db, ref);
          return {
            tool: name,
            ...heading,
            ...pageText(ref, text, offset),
            before: before.data[0] ? "item:" + before.data[0].id : null,
            after: after.data[0] ? "item:" + after.data[0].id : null,
          };
        }
        text = await readRecord(db, ref);
        return { tool: name, ...pageText(ref, text, offset) };
      }
      throw new Error("Unknown record tool");
    },
  };
}
