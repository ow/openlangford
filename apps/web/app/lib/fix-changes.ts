/** What a Fix run did to the page, slot by slot, so staff can read each edit where it sits (components/admin/
 * fix-changes.tsx) instead of in a report beside it. Built from the page the run read before its writes and the page
 * as rendered after them, but only for the entries the run itself acted on: anything else that moved in the meantime
 * (another editor, an ingest) is not the agent's and is left out. */
export type AgentChange = {
  /** The entry ("agenda-4204"), or null for the topic's summary, status line and badge. */
  key: string | null;
  field: "summary" | "status" | "badge" | "headline" | "description" | "decision" | "entry";
  /** decision: the motion's id, so the right line is found on the page. */
  id?: number;
  kind: "changed" | "added" | "removed" | "not_changed";
  before: string | null;
  after: string | null;
  /** Why: the reason nothing changed, or what a removal rests on. */
  note?: string | null;
  /** The record the flag's evidence came from, for the "Read record" link. */
  ref?: string | null;
  /** removed: the entry that came after it, to mark where it was. */
  nextKey?: string | null;
};

export type SnapshotEntry = {
  key: string; text: string; agendaHeadline?: string; agendaDescription?: string;
  agendaDecisions?: { id: number; text?: string }[];
};
export type PageSnapshot = { summary: string | null; status: string | null; badge: string | null; entries: SnapshotEntry[] };

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };
// The text a reader sees, as the browser gives it (textContent): a link or emphasis inside a sentence adds no space,
// so "<a>Adopted</a>: Council…" is "Adopted: Council…". Only a line break separates words.
const plain = (html: string) => html.replace(/<!--[\s\S]*?-->/g, "").replace(/<br\b[^>]*>/gi, " ").replace(/<[^>]+>/g, "")
  .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) =>
    code[0] === "#" ? String.fromCodePoint(code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10))
      : ENTITIES[code.toLowerCase()] ?? whole)
  .replace(/\s+/g, " ").trim();

/** The topic's summary and status line as the page shows them (routes/matter-detail.tsx: #topic-summary, and the
 * last paragraph of #topic-status, under its "Status" label). */
export function topicText(html: string): { summary: string | null; status: string | null } {
  const summary = html.match(/<p\b[^>]*\bid="topic-summary"[^>]*>([\s\S]*?)<\/p>/)?.[1];
  const box = html.match(/<div\b[^>]*\bid="topic-status"[^>]*>([\s\S]*?)<\/div>/)?.[1];
  const status = box ? [...box.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/g)].at(-1)?.[1] : undefined;
  return { summary: summary ? plain(summary) || null : null, status: status ? plain(status) || null : null };
}

export function pageSnapshot(html: string, page: { entries: SnapshotEntry[]; matterBadge?: string }): PageSnapshot {
  return { ...topicText(html), badge: page.matterBadge ?? null, entries: page.entries };
}

const same = (a?: string | null, b?: string | null) => (a ?? "").replace(/\s+/g, " ").trim() === (b ?? "").replace(/\s+/g, " ").trim();

/**
 * The run's changes in page order. `touched` holds the entries the run acted on, and null when it rewrote the
 * summary; `why` gives the reason an entry (or the summary) was left as it was; `refs` the record behind each.
 */
export function pageChanges(before: PageSnapshot, after: PageSnapshot, touched: Set<string | null>,
  why: Map<string | null, string> = new Map(), refs: Map<string | null, string> = new Map()): AgentChange[] {
  const out: AgentChange[] = [];
  const ref = (key: string | null) => (refs.get(key) ? { ref: refs.get(key)! } : {});
  if (touched.has(null)) {
    const top = (["summary", "status", "badge"] as const).filter((f) => !same(before[f], after[f]));
    for (const field of top) {
      out.push({ key: null, field, kind: after[field] ? (before[field] ? "changed" : "added") : "removed",
        before: before[field], after: after[field], ...ref(null) });
    }
    if (!top.length && why.has(null)) out.push({ key: null, field: "summary", kind: "not_changed", before: before.summary, after: after.summary, note: why.get(null) });
  }
  const was = new Map(before.entries.map((e) => [e.key, e]));
  const now = new Map(after.entries.map((e) => [e.key, e]));
  const label = (e: SnapshotEntry) => e.agendaHeadline || e.text;
  // Entries taken off the page, each placed before the first entry after it that is still there.
  const removedBefore = new Map<string | null, AgentChange[]>();
  before.entries.forEach((e, i) => {
    if (!touched.has(e.key) || now.has(e.key)) return;
    const nextKey = before.entries.slice(i + 1).find((x) => now.has(x.key))?.key ?? null;
    removedBefore.set(nextKey, [...(removedBefore.get(nextKey) || []),
      { key: e.key, field: "entry", kind: "removed", before: label(e), after: null, nextKey, ...(why.has(e.key) ? { note: why.get(e.key) } : {}), ...ref(e.key) }]);
  });
  for (const e of after.entries) {
    out.push(...(removedBefore.get(e.key) || []));
    if (!touched.has(e.key)) continue;
    const old = was.get(e.key);
    if (!old) { out.push({ key: e.key, field: "entry", kind: "added", before: null, after: label(e), ...ref(e.key) }); continue; }
    const found: AgentChange[] = [];
    const diff = (field: AgentChange["field"], a?: string, b?: string, id?: number) => {
      if (!same(a, b)) found.push({ key: e.key, field, ...(id ? { id } : {}), kind: b ? (a ? "changed" : "added") : "removed", before: a ?? null, after: b ?? null, ...ref(e.key) });
    };
    if (old.agendaHeadline !== undefined || e.agendaHeadline !== undefined || old.agendaDescription !== undefined || e.agendaDescription !== undefined) {
      diff("headline", old.agendaHeadline, e.agendaHeadline);
      diff("description", old.agendaDescription, e.agendaDescription);
      const ids = new Set([...(old.agendaDecisions || []), ...(e.agendaDecisions || [])].map((d) => d.id));
      for (const id of ids) diff("decision", old.agendaDecisions?.find((d) => d.id === id)?.text, e.agendaDecisions?.find((d) => d.id === id)?.text, id);
    } else diff("entry", old.text, e.text);
    if (!found.length && why.has(e.key)) {
      found.push({ key: e.key, field: "entry", kind: "not_changed", before: label(old), after: label(e), note: why.get(e.key) });
    }
    out.push(...found);
  }
  out.push(...(removedBefore.get(null) || []));
  return out;
}

export type DiffPart = { text: string; kind: "same" | "gone" | "new" };

/** The old and new wording as one run of text: what stayed, what went, what came, in reading order (the words a
 * change replaced come just before the ones that replaced them). Whole words only: a reader checks "adopted" against
 * "agreed to consider adopting", not three letters of it. */
export function diffParts(before: string, after: string): DiffPart[] {
  const a = before.match(/\S+/g) ?? [], b = after.match(/\S+/g) ?? [];
  // Longest common subsequence of words; entries are a sentence or two, so the table stays small.
  const lcs = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) {
    lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  }
  const parts: DiffPart[] = [];
  const push = (kind: DiffPart["kind"], word: string) => {
    const last = parts.at(-1);
    // Neighbouring words read as one mark.
    if (last?.kind === kind) last.text += ` ${word}`; else parts.push({ text: word, kind });
  };
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { push("same", a[i]); i++; j++; }
    else if (i < a.length && (j === b.length || lcs[i + 1][j] >= lcs[i][j + 1])) push("gone", a[i++]);
    else push("new", b[j++]);
  }
  return parts;
}

/** "3 changed, 1 not changed": the one line the toolbar says about a run, the rest being on the page. */
export function changesSummary(changes: AgentChange[]): string {
  const count = (kinds: AgentChange["kind"][]) => changes.filter((c) => kinds.includes(c.kind)).length;
  const changed = count(["changed", "added"]), removed = count(["removed"]), kept = count(["not_changed"]);
  return [changed ? `${changed} changed` : "", removed ? `${removed} removed` : "", kept ? `${kept} not changed` : ""].filter(Boolean).join(", ");
}
