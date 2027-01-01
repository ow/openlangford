import { z } from "zod";
import { decisionBlocks } from "./record-decisions.server";

export const PropertyCitations = z.array(z.string()).describe(
  "Exact IDs from [cite ID] labels for all primary passages that together establish a supported statement; otherwise [].",
);

export type Passage = {
  ref: string; selector?: string; heading: string; record: string; quote: string;
  /** Actual item titles/motion rows linked to this section at its meeting.
   * Only the conflict rule uses them; they are never proof or the passage's heading. */
  conflictRecords?: string[];
};
export type PropertyPassages = Map<string, Map<string, Passage>>;

export const withoutPassageLabels = (text: string) => text.replace(/\[cite (?:motion|section):\d+(?:\/\d+)?\]/g, "");

/** Give the verifier a handle on an actual primary passage, not on its own transcription.
 * Keep the motion with its printed result. In minutes put a break AFTER each outcome so
 * a vote from the next motion cannot supply the result. All of the text still goes to the
 * verifier; selection is by the model, not keyword matching or a list of preferred votes. */
export function markPassages(index: Map<string, Passage> | undefined, ref: string, heading: string, text: string, conflictRecords: string[] = []): string {
  if (!index || !text) return text;
  const motion = ref.startsWith("motion:");
  const record = heading + "\n" + (motion ? "  MOTION: " : "") + text;
  const add = (id: string, quote: string) => {
    const previous = index.get(id);
    const same = previous?.ref === ref && previous.heading === heading && previous.record === record && previous.quote === quote;
    const linked = [...new Set([...(same ? previous.conflictRecords ?? [] : []), ...conflictRecords])];
    index.set(id, { ref, selector: id, heading, record, quote, ...(linked.length ? { conflictRecords: linked } : {}) });
    return `[cite ${id}]`;
  };
  if (motion) return text + " " + add(ref, text);
  const parts: string[] = [];
  let start = 0;
  for (const block of decisionBlocks(text)) {
    parts.push(text.slice(start, block.end));
    start = block.end;
  }
  // Only segment prose AFTER the final outcome. Even a long resolution
  // must remain intact, including the conditions preceding its result.
  const tail = text.slice(start);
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
    add(ref + "/" + (i + 1), span.trim()) + " " + span).join(" ");
}

/** A named passage must come from one of the claim's own records. Do not salvage half
 * of a compound citation when any part is unknown, ambiguous or out of scope. */
export function citedPassages(index: PropertyPassages, context: string | undefined, ids: string[]): Passage[] {
  const result: Passage[] = [];
  for (const id of new Set(ids.map(id => id.trim().replace(/^\[cite ([^\]]+)\]$/, "$1")))) {
    const hits = [...index].flatMap(([key, values]) => {
      const found = values.get(id);
      return found ? [{ key, found }] : [];
    });
    // The same source can appear in several proposal contexts: its primary
    // text/provenance (not the enclosing context) determines identity.
    const identity = (p: Passage) => JSON.stringify([p.ref, p.quote, p.heading, p.record]);
    const unique = new Map(hits.filter(h => !context || h.key === context).map(({found}) => [identity(found), found]));
    if (unique.size !== 1) return [];
    const [key, passage] = [...unique.entries()][0];
    // A copy in another context still describes the same physical section.
    // Keep its genuine same-meeting conflicts as vetoes, never as evidence
    // for the selected context. A clean alias cannot hide the disputed vote.
    const conflictRecords = [...new Set(hits.filter(h => identity(h.found) === key)
      .flatMap(h => h.found.conflictRecords ?? []))];
    result.push({ ...passage, ...(conflictRecords.length ? { conflictRecords } : {}) });
  }
  return result;
}

/** During research some models put [cite ...] labels in the single-record ref
 * instead. Accept only an explicit list of selectors. Never mine an explanation,
 * silently drop unknown IDs, or turn ordinary record refs into made-up spans. */
export function researchSelectors(finding: { citations?: string[]; ref: string | null }): string[] | undefined {
  if (finding.citations?.length) return finding.citations;
  const ref = finding.ref?.trim();
  if (!ref || !(/\bcite\s|section:\d+\//.test(ref) || /^motion:\d+[,;\s]+motion:/.test(ref))) return;
  return ref.replace(/\[cite ([^\]]+)\]/g, "$1").split(/[;,\s]+/).filter(id => id !== "cite");
}
