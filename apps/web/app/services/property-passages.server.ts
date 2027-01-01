import { z } from "zod";
import { namesProperty } from "./property-search.server";
import { blockClaims, decisionBlocks, instruments, motionClaims, recordTitle, tidy } from "./record-decisions.server";

export const PropertyCitations = z.array(z.string()).describe(
  "Exact IDs from [cite ID] labels for all primary passages that together establish a supported statement; otherwise [].",
);

export type Passage = {
  ref: string; selector?: string; heading: string; record: string; quote: string;
  meetingId?: number;
  /** Exact ordinary paragraphs outside the operative votes in mixed
   * minutes. Internal provenance used to distinguish reported facts. */
  nonOperativeProse?: string[];
  /** Additional primary text identifying a short, numbered vote. Never supplies a result. */
  identity?: { selector: string; heading: string; passage: string; kind: "same_vote" | "same_file" }[];
  /** Actual primary excerpts naming the same file and the requested lot.
   * Candidates for the site judge only, never substitute vote evidence. */
  siteIdentity?: {selector:string;heading:string;passage:string}[];
  /** Actual item titles/motion rows linked to this section at its meeting.
   * Only the conflict rule uses them; they are never proof or the passage's heading. */
  conflictRecords?: string[];
};
export type PropertyPassages = Map<string, Map<string, Passage>>;

export const withoutPassageLabels = (text: string) => text.replace(/\[(?:cite|end) (?:motion|section):\d+(?:\/\d+)?\]/g, "");

/** Original document formatting separates a factual report paragraph
 * from the title, mover/seconder labels and the operative resolution.
 * Use the exact primary paragraphs only, not semantic keyword guesses. */
function nonOperativeParagraphs(raw: string): string[] {
  const blocks = decisionBlocks(raw,"property");
  if (!blocks.length || blocks.some(b=>!b.body)) return [];
  const ordinary: string[] = [];
  let from = 0;
  for (const block of blocks) {
    ordinary.push(raw.slice(from,block.start));
    from = block.end;
  }
  ordinary.push(raw.slice(from));
  return ordinary.flatMap(text=>text.split(/\n[ \t]*\n/)).map(text=>text.trim()).filter(text=>
    text.length && !/^\s*(?:#{1,6}\s|\[Image|\*{0,2}(?:MOVED|SECONDED)|COUNCILLOR\b|MAYOR\b|["“])/i.test(text) &&
    !/(?:^|\n)\s*\*{0,2}(?:MOVED|SECONDED)\b/i.test(text) && /[\p{L}\p{N}]/u.test(text)
  ).map(tidy);
}

/** Give the verifier a handle on an actual primary passage, not on its own transcription.
 * Keep the motion with its printed result. In minutes put a break AFTER each outcome so
 * a vote from the next motion cannot supply the result. All of the text still goes to the
 * verifier; selection is by the model, not keyword matching or a list of preferred votes. */
export function markPassages(index: Map<string, Passage> | undefined, ref: string, heading: string, text: string, conflictRecords: string[] = [], meetingId?: number, rawText = text): string {
  if (!index || !text) return text;
  const motion = ref.startsWith("motion:");
  // Retain the original line layout in the citation index. The printed
  // result may be a title-case word on its own line; flattening before
  // locating votes destroys that objective evidence.
  const source = motion ? text : rawText;
  const record = heading + "\n" + (motion ? "  MOTION: " : "") + source;
  const prose = motion ? [] : nonOperativeParagraphs(rawText);
  const add = (id: string, quote: string) => {
    const previous = index.get(id);
    const same = previous?.ref === ref && previous.meetingId === meetingId && previous.heading === heading && previous.record === record && previous.quote === quote;
    const linked = [...new Set([...(same ? previous.conflictRecords ?? [] : []), ...conflictRecords])];
    const nonOperativeProse = prose.filter(p=>tidy(quote).includes(p));
    index.set(id, { ref, selector: id, heading, record, quote, meetingId,
      ...(nonOperativeProse.length ? {nonOperativeProse} : {}), ...(linked.length ? { conflictRecords: linked } : {}) });
    // The id used to follow a motion but precede a section. In consecutive
    // votes that made the *next* selector look like the previous vote's ID.
    return `[cite ${id}] ${motion ? "MOTION: " : ""}${quote} [end ${id}]`;
  };
  if (motion) return add(ref, text);
  const parts: string[] = [];
  let start = 0;
  for (const block of decisionBlocks(source,"property")) {
    parts.push(source.slice(start, block.end));
    start = block.end;
  }
  // Only segment prose AFTER the final outcome. Even a long resolution
  // must remain intact, including the conditions preceding its result.
  const tail = source.slice(start);
  if (tail.length >= 1600) {
    // Long reports without votes: preserve every sentence, including figures and conditions.
    const chunks: string[] = [];
    for (const sentence of tail.split(/(?<=[.!?])(?=\s+[A-Z])/)) {
      if (chunks.length && chunks[chunks.length - 1].length + sentence.length < 1400) chunks[chunks.length - 1] += sentence;
      else chunks.push(sentence);
    }
    parts.push(...chunks);
  } else if (tail.length) parts.push(tail);
  return parts.map((span, i) => span.trim().length < 10 ? span :
    add(ref + "/" + (i + 1), span.trim())).join(" ");
}

/** A bare "adopt Bylaw No. 1661" is a decision, but the subject is missing.
 * Keep the selected vote intact. Add only identifying words from that proposal:
 * its own unambiguous minutes heading over the identical motion and result, or
 * a carried clause naming the identical numbered, quoted bylaw title. Never
 * infer subject from a nearby vote, reused address or the topic's name. */
function motionIdentity(vote: Passage, own: Map<string, Passage>): Passage["identity"] {
  if (!vote.ref.startsWith("motion:") || !vote.meetingId) return;
  const [words, rest] = vote.quote.split(" | RESULT: ");
  const result = rest?.split(" | ")[0];
  const title = recordTitle(vote.heading);
  const names = instruments(words);
  const name = names[0];
  if (!title || !result || names.length !== 1 || !name.startsWith("Bylaw ") ||
      instruments(title).join() !== name || !motionClaims(words, result, title)
        .some(c => c.decided && (c.kind === "adopted" || c.kind === "reading"))) return;
  const quotedTitle = (text: string) => text.match(/["“]([^"”]{20,})["”]/)?.[1];
  const exactTitle = quotedTitle(title);
  const headings: NonNullable<Passage["identity"]> = [];
  const subjects: NonNullable<Passage["identity"]> = [];
  for (const p of own.values()) {
    if (!p.selector || !p.meetingId || !/^SECTION \d+ \([^)]+\): Unattached minutes /.test(p.heading) ||
        !p.quote.includes(name.slice("Bylaw ".length))) continue;
    const blocks = decisionBlocks(p.quote,"property");
    if (blocks.length !== 1 || !blocks[0].body) continue;
    const block = blocks[0];
    // Multiple occurrences of the same motion, different files, or a
    // conflicting heading are not an unambiguous identity match.
    const claims = blockClaims(block).filter(c => c.instruments.includes(name));
    if (claims.length !== 1 || !claims[0].decided || claims[0].instruments.length !== 1) continue;
    if (p.meetingId === vote.meetingId && result === block.result && tidy(block.body) === tidy(words) &&
        block.heading?.bylaws.join() === name && instruments(p.quote).join() === name) {
      headings.push({ selector: p.selector, heading: p.heading, passage: p.quote, kind: "same_vote" });
    } else if (exactTitle && instruments(exactTitle).join() === name &&
        (!block.heading?.bylaws.length || block.heading.bylaws.includes(name)) &&
        claims[0].kind === "reading" && quotedTitle(claims[0].quote) === exactTitle &&
        p.quote.includes(claims[0].quote)) {
      // A resolution can cover multiple files. Supply only the exact operative
      // clause naming this bylaw, not a sibling clause or an omnibus heading.
      // The earlier vote's stage and meeting date are not subject metadata.
      // The title and its trailing description are a verbatim fragment of
      // this bylaw's own clause; the original selector preserves provenance.
      const start = claims[0].quote.indexOf(exactTitle);
      subjects.push({ selector: p.selector, heading: "Same numbered bylaw (identity only)", kind: "same_file",
        passage: claims[0].quote.slice(start - 1) });
    }
  }
  return [...(headings.length === 1 ? headings : []), ...(subjects.length === 1 ? subjects : [])];
}

/** Find primary identity candidates within the same proposal for a bare
 * numbered resolution. Exact file match for retrieval, semantic site
 * connection for the independent judge. Do not inherit mere app links.
 * Keep whole selected primary passages, not assembled excerpts. */
export function siteIdentityFor(own:Map<string,Passage>|undefined, quote:string, heading:string|undefined,
    address:string|undefined, selected?:string):Passage["siteIdentity"]{
  if(!own||!address)return;
  const parsed=/^(\d+[a-z]?)\s+(.+)$/i.exec(address);
  if(!parsed)return;
  const lot={civic_number:parsed[1],street:parsed[2]};
  if(namesProperty(quote,lot)||namesProperty(heading??"",lot))return;
  const inText=instruments(quote);
  const files=inText.length?inText:instruments(heading);
  if(!files.length)return;
  const candidates:NonNullable<Passage["siteIdentity"]>=[];
  let size=0;
  for(const p of own.values()){
    if(!p.selector||p.selector===selected)continue;
    const ids=instruments(p.quote);
    const named=ids.length?ids:instruments(p.heading);
    if(!files.some(id=>named.includes(id)))continue;
    // For identity-only context do not present an omnibus vote on a
    // sibling file as if it identified this file. A selected full packet
    // can still be evaluated by the normal proof path where needed.
    if(named.some(id=>files.some(file=>file.split(" ")[0]===id.split(" ")[0])&&!files.includes(id)))continue;
    if(!namesProperty(p.quote,lot)&&!namesProperty(p.heading,lot))continue;
    const text=p.quote;
    if(size+text.length>16_000)continue;
    candidates.push({selector:p.selector,heading:p.heading,passage:text});size+=text.length;
    if(candidates.length===6)break;
  }
  return candidates.length?candidates:undefined;
}
export type SelectionIssue = { selector: string; reason: "unknown" | "out_of_scope" | "ambiguous" | "invalid_format" };

/** A named passage must come from one of the claim's own records. Do not salvage half
 * of a compound citation when any part is unknown, ambiguous or out of scope. */
export function citedPassages(index: PropertyPassages, context: string | undefined, ids: string[], reject?: (issue: SelectionIssue) => void, propertyAddress?:string): Passage[] {
  const result: Passage[] = [];
  // Some responses pack multiple labelled selectors into one array element.
  // Split only explicit lists. Stray prose or an unknown ID rejects the entire set.
  const selectors = ids.flatMap(splitSelectors);
  for (const id of new Set(selectors)) {
    const hits = [...index].flatMap(([key, values]) => {
      const found = values.get(id);
      return found ? [{ key, found }] : [];
    });
    // The same source can appear in several proposal contexts: its primary
    // text/provenance (not the enclosing context) determines identity.
    const identity = (p: Passage) => JSON.stringify([p.ref, p.meetingId, p.quote, p.heading, p.record, p.nonOperativeProse ?? []]);
    const unique = new Map(hits.filter(h => !context || h.key === context).map(({found}) => [identity(found), found]));
    if (unique.size !== 1) {
      const identifier = /^(?:section|item|motion|source|bylaw):\d{1,12}(?:\/\d{1,8})?$/.test(id);
      reject?.({ selector: identifier ? id : "(malformed)", reason: !identifier ? "invalid_format" :
        unique.size ? "ambiguous" : hits.length ? "out_of_scope" : "unknown" });
      return [];
    }
    const [key, passage] = [...unique.entries()][0];
    // A copy in another context still describes the same physical section.
    // Keep its genuine same-meeting conflicts as vetoes, never as evidence
    // for the selected context. A clean alias cannot hide the disputed vote.
    const conflictRecords = new Set(hits.filter(h => identity(h.found) === key)
      .flatMap(h => h.found.conflictRecords ?? []));
    const owners = hits.filter(h => (!context || h.key === context) && identity(h.found) === key);
    const own = owners.length === 1 ? index.get(owners[0].key) : undefined;
    const details = own && motionIdentity(passage, own);
    // A matching minutes heading used for context is still subject to
    // the record-conflict rule, including its aliases in other proposals.
    for (const detail of details ?? []) {
      const source = own!.get(detail.selector)!;
      conflictRecords.add(source.record);
      for (const scope of index.values()) {
        const copy = scope.get(detail.selector);
        if (copy && identity(copy) === identity(source))
          for (const record of copy.conflictRecords ?? []) conflictRecords.add(record);
      }
    }
    const site=siteIdentityFor(own,passage.quote,passage.heading,propertyAddress,passage.selector);
    result.push({ ...passage, ...(details?.length ? { identity: details } : {}),...(site?.length?{siteIdentity:site}:{}),
      ...(conflictRecords.size ? { conflictRecords: [...conflictRecords] } : {}) });
  }
  return result;
}

function splitSelectors(value: string): string[] {
  return value.trim().replace(/\[cite ([^\]]+)\]/g, "$1").split(/[,;\s]+/);
}

/** During research some models put [cite ...] labels in the single-record ref
 * instead. Accept only an explicit list of selectors. Never mine an explanation,
 * silently drop unknown IDs, or turn ordinary record refs into made-up spans. */
export function researchSelectors(finding: { citations?: string[]; ref: string | null; quote?: string | null }): string[] | undefined {
  const ref = finding.ref?.trim();
  if (finding.citations?.length) {
    const selectors = finding.citations.flatMap(splitSelectors);
    // A redundant parent section is unambiguous when the exact child is
    // present. Never let a citations array hide a second, conflicting ref.
    if (ref) for (const extra of splitSelectors(ref)) {
      if (/^section:\d+$/.test(extra) && selectors.some(s => s.startsWith(extra + "/"))) continue;
      selectors.push(extra);
    }
    return selectors;
  }
  if (!finding.quote && ref && /^motion:\d+$/.test(ref)) return [ref];
  if (!ref || !(/\bcite\s|section:\d+\//.test(ref) || /^motion:\d+[,;\s]+motion:/.test(ref))) return;
  return splitSelectors(ref.replace(/^cite\s+/, ""));
}

/** Unattached records are candidates, never a verdict. An application number can
 * first appear on a later item; the earlier report need not repeat a generated
 * agenda title word for word. Keep this index local to a single proposal. */
export type ResearchSection = {
  ref: string; heading: string; text: string; meetingId: number; conflicts: string[];
};
export type PropertyScope = {
  civic_number?: string | null; street?: string | null;
  files: string[];
  deferred: Map<string, ResearchSection>;
};

/** A search result alone cannot mint a selector. Only a full read of a
 * section already located by physical meeting + file in this proposal can
 * add passages, and only to this question's private copy of the index. */
export function sectionReader(index: PropertyPassages, scopes: Map<string,PropertyScope>, context?: string) {
  const local = new Map(index);
  const copied = new Set<string>();
  function open(ref:string) {
    const labels = new Set<string>();
    for (const [key, scope] of scopes) {
      if (context && context !== key) continue;
      const section = scope.deferred.get(ref);
      const own = local.get(key);
      if (!section || !own || [...own.values()].some(p => p.ref === ref)) continue;
      if (!copied.has(key)) {
        local.set(key, new Map(own));
        copied.add(key);
      }
      const { heading, text, meetingId, conflicts } = section;
      const marked = markPassages(local.get(key), ref, heading, text.replace(/\s+/g," "), conflicts, meetingId, text);
      labels.add(heading + "\n" + marked);
    }
    return labels.size ? [...labels].join("\n") : undefined;
  }
  return { index:local, open };
}
