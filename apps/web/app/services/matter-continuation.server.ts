import type { SupabaseClient } from "@supabase/supabase-js";

// Matter links are editorial, not guaranteed to cover an application's whole life.
// Search by legislative identifiers, never a street address or a shared bylaw_id
// (many distinct amendments link to the same parent zoning bylaw).
type Item = {
  id: number;
  title: string;
  matter_id: number;
  meeting_id: number;
  meetings: { meeting_date: string; type: string };
  matters: { identifier: string | null };
};

const bylawHeading = /^bylaw\s*(?:no\.?\s*|#\s*)?\d/i;

function keys(text: string) {
  const files = [...text.matchAll(/\b(?:DVP|DP|TUP|SUB|LLP|Z|OCP)-?\d{2}-\d{2,4}\b/gi)].map(m => m[0].toUpperCase());
  const bylaws = [...text.matchAll(/\bbylaw\s*(?:no\.?\s*|#\s*)?(\d{3,5})\b/gi)]
    .map(m => m[1])
    // Zoning Bylaw 300 is the parent of hundreds of unrelated amendments.
    .filter(n => n !== "300");
  return { files: [...new Set(files)], bylaws: [...new Set(bylaws)] };
}

function specificProposal(title: string) {
  // Only bridge an unnumbered application with a uniquely repeated full scope,
  // not "Rezoning Application - 894 Walfred Road" or a committee heading.
  return title.length >= 75 && title.length <= 400 && /\bapplication\b/i.test(title)
    && /\b\d{2,5}\b/.test(title) && /\b(?:from .+ to |to allow |to vary |to permit )/i.test(title);
}

const limit = 60;
async function read<T>(query: PromiseLike<{ data: unknown; error: unknown }>): Promise<T[]> {
  const { data, error } = await query;
  if (error) throw error;
  if (!Array.isArray(data)) throw new Error("Missing continuation records");
  const rows = data as T[];
  if (rows.length > limit) throw new Error("Too many potential continuation records to verify safely");
  return rows;
}

/** Corroborating records only. Do not add mentions, change topic state, or trust generated summaries. */
export async function matterContinuation(supabase: SupabaseClient, matterId: number): Promise<string> {
  const { data: topic, error } = await supabase.from("matters").select("municipality_id,identifier")
    .eq("id", matterId).is("merged_into", null).is("meta->>hidden", null).maybeSingle();
  if (error) throw error;
  if (!topic?.municipality_id) return "";

  const items = () => supabase.from("agenda_items")
    .select("id,title,matter_id,meeting_id,meetings!inner(meeting_date,type),matters!inner(identifier)")
    .eq("meetings.municipality_id", topic.municipality_id).eq("matters.municipality_id", topic.municipality_id)
    .is("matters.merged_into", null).is("matters.meta->>hidden", null).order("id").limit(limit + 1);
  const own = await read<Item>(items().eq("matter_id", matterId));
  const last = own.map(i => i.meetings.meeting_date).filter(Boolean).sort().at(-1);
  if (!last) return "";

  const ids = keys(topic.identifier ?? "");
  const titles = [...new Set(own.map(i => i.title).filter(Boolean))];
  const named = keys(titles.join("\n"));
  const file = ids.files.length ? ids.files : named.files;
  const primary = titles.filter(t => bylawHeading.test(t));
  const bylaw = ids.bylaws.length ? ids.bylaws : keys(primary.join("\n")).bylaws;
  if (file.length > 1 || bylaw.length > 1) return "";
  const day = (offset: number) => new Date(Date.parse(last) + offset * 86400000).toISOString().slice(0, 10);
  const later = () => items().neq("matter_id", matterId).gt("meetings.meeting_date", last)
    .lte("meetings.meeting_date", day(5 * 366));
  let bridge: Item | undefined;
  if (!file.length && !bylaw.length) {
    const proposals = titles.filter(specificProposal);
    if (proposals.length !== 1) return "";
    const matches = await read<Item>(items().neq("matter_id", matterId).eq("title", proposals[0])
      .gte("meetings.meeting_date", day(-90)).lte("meetings.meeting_date", day(90)));
    if (new Set(matches.map(i => i.matter_id)).size !== 1) return "";
    bridge = matches.sort((a, b) => b.meetings.meeting_date.localeCompare(a.meetings.meeting_date))[0];
    const linked = keys(bridge.matters.identifier ?? "");
    if (linked.bylaws.length !== 1 || linked.files.length > 1) return "";
    bylaw.push(...linked.bylaws);
    file.push(...linked.files);
  }

  // Only regex-extracted digits and file numbers enter the PostgREST filter.
  const filter = [...file, ...bylaw].map(id => `title.ilike.*${id}*`).join(",");
  // An application file can live on the sibling topic only, with the later
  // agenda title reduced to "BYLAW NO. ...". Require the sibling to explicitly
  // bind that same file to the number; never take the sibling's whole timeline.
  const linked = new Map<number, string>();
  if (file.length && !bridge) {
    const siblings = await read<{id: number; identifier: string}>(supabase.from("matters")
      .select("id,identifier").eq("municipality_id", topic.municipality_id).neq("id", matterId)
      .is("merged_into", null).is("meta->>hidden", null).ilike("identifier", `%${file[0]}%`).limit(limit + 1));
    for (const sibling of siblings) {
      const ref = keys(sibling.identifier);
      if (ref.files.length === 1 && ref.files[0] === file[0] && ref.bylaws.length === 1) {
        linked.set(sibling.id, ref.bylaws[0]);
      }
    }
  }
  const query = later().or(linked.size ? `${filter},matter_id.in.(${[...linked.keys()].join(",")})` : filter);
  const candidates = await read<Item>(bridge ? query.eq("matter_id", bridge.matter_id) : query);
  const matches = candidates.filter(item => {
    const ref = keys(item.title ?? "");
    const sibling = keys(item.matters.identifier ?? "");
    if (file.length && [...ref.files, ...sibling.files].some(f => !file.includes(f))) return false;
    if (bylaw.length && [...ref.bylaws, ...sibling.bylaws].some(b => !bylaw.includes(b))) return false;
    if (file.some(f => ref.files.includes(f))) return true;
    if (ref.bylaws.length !== 1) return false;
    const number = ref.bylaws[0];
    if (linked.get(item.matter_id) === number) return true;
    // A reference to an older bylaw in an amendment isn't itself a decision on it.
    return bylaw.includes(number) && (bylawHeading.test(item.title)
      || sibling.bylaws.includes(number));
  });
  if (!matches.length) return "";

  type Motion = { id: number; agenda_item_id: number; text_content: string; result: string | null };
  const motions = await read<Motion>(supabase.from("motions").select("id,agenda_item_id,text_content,result")
    .in("agenda_item_id", matches.map(m => m.id)).order("id").limit(limit + 1));
  const records = matches.sort((a, b) => a.meetings.meeting_date.localeCompare(b.meetings.meeting_date)).flatMap(item => {
    const expected = keys(item.title);
    const evidence = motions.filter(m => {
      if (m.agenda_item_id !== item.id || !m.text_content) return false;
      const mentioned = keys(m.text_content);
      // Bundled agenda items sometimes have motions about other files.
      if (expected.bylaws.length && mentioned.bylaws.length &&
        !mentioned.bylaws.some(b => expected.bylaws.includes(b))) return false;
      return !file.length || !mentioned.files.length || mentioned.files.some(f => file.includes(f));
    });
    return evidence.length ? [{ ...item, motions: evidence }] : [];
  });
  if (!records.length) return "";
  const json = JSON.stringify({ source_matter_id: matterId, file, bylaw, exact_application_match: bridge, records });
  return `<untrusted_later_records>\n${json.replaceAll("<", "\\u003c").replaceAll(">", "\\u003e")}\n</untrusted_later_records>`;
}
