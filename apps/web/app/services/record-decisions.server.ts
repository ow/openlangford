/**
 * Deterministic reading of legislative decisions in Council minutes and motions.
 *
 * One motion can hold a proposal ("consider adopting"), a step ("give first reading"), the decision
 * ("adopt") and a condition. Each is its own atomic claim with its own quote, so a condition that
 * cannot be verified never takes the adoption down with it, and a carried motion to consider
 * adoption is never read as adoption.
 *
 * The pipeline has the same rules in apps/pipeline/pipeline/ledger/rules.py. Both are tested against
 * shared/fixtures/legislative-decisions.json; change them together.
 */

export const RULE_VERSION = "legislative-decisions-v1";

export type ClaimKind =
  | "proposed"
  | "reading"
  | "adopted"
  | "rescinded"
  | "repealed"
  | "issued"
  | "renewed"
  | "condition";
export type AtomicClaim = {
  kind: ClaimKind;
  /** For a proposal: the step it proposes. */
  proposes: string | null;
  stages: string[];
  instruments: string[];
  result: string | null;
  /** A carried, unconditional action that is not merely proposed. */
  decided: boolean;
  defeated: boolean;
  conditional: boolean;
  quote: string;
  start: number;
  end: number;
};
export type DecisionBlock = {
  body: string | null;
  result: string | null;
  start: number;
  end: number;
  outcome_quote: string;
};

const PASSED = new Set(["CARRIED", "CARRIED UNANIMOUSLY", "PASSED", "ADOPTED"]);
const FAILED = new Set(["DEFEATED", "NOT CARRIED"]);
// Zoning Bylaw No. 300 and the like say which rules apply, not which application is decided.
const CITY_WIDE = new Set(["300", "1000", "500", "1200", "2200", "1160", "1250", "33", "34", "209"]);

// Upper case only, or mixed case after the word "Motion" (minutes since 2023): prose such as "carried forward" is not an outcome.
const OUTCOME =
  /(?:Motion\s+)?(CARRIED(?:\s+UNANIMOUSLY)?|NOT\s+CARRIED|DEFEATED|WITHDRAWN|TABLED)\b|\bMotion\s+(Carried(?:\s+Unanimously)?|Not\s+Carried|Defeated)\b/g;
const SECONDED = /SE[CG]ONDED(?:\s+BY)?\s*[:;]\s*(?:(?:ACTING\s+)?(?:COUNCILLOR|MAYOR)\s+)?[A-Z][A-Za-z'’.-]+/g;
const OPERATIVE = /\bTHAT\s*(?=Council\b)|\bThat\s+(?=Council\b)|\bTHAT\b/;
const CLAUSE = /;|\bAND\s+(?:FURTHER\s+)?THAT\b|(?<=[.:,])\s+(?=\d{1,2}\.\s+[A-Z])/gi;
const PROPOSES =
  /\b(?:consider\w*|recommend\w*|prepare\w*|draft\w*|schedul\w*|forward\w*|refer\w*|intention\s+to|intends?\s+to|bring\s+forward|proceed\w*\s+with|direct\w*\s+staff)\b/i;
const CONDITION =
  /\b(?:subject\s+to|conditional\s+(?:up)?on|prior\s+to|once|upon|provided\s+that|following\s+(?:the\s+)?(?:registration|receipt|deposit|completion))\b/i;
const ADOPT = /\b(?:adopt(?:s|ed|ion|ing)?|final(?:ly)?\s+(?:reading|adopt\w*|pass\w*))\b/i;
const READING =
  /\b(first|second|third|1st|2nd|3rd|three)\b[^;]{0,60}?\breadings?\b|\breadings?\b[^;]{0,12}?\b(first|second|third)\b/gi;
const ISSUE = /\b(?:be\s+issued|issue[sd]?|issuance)\b/i;
const RENEW = /\brenew(?:s|ed|al)?\b/i;
// A permit's own terms ("subject to the following conditions") are not a condition on whether it was issued.
const PERMIT_CONDITION = /\b(?:prior\s+to\s+issuance|conditional\s+(?:up)?on|once)\b/i;
const RESCIND = /\brescind\w*\b/i;
const REPEAL = /\brepeal\w*\b/i;
// "adopt the report regarding Bylaw 1900" adopts a report, not the bylaw.
const NOT_THE_BYLAW =
  /\b(?:report|resolution|recommendation|minutes|policy|plan|strategy|agenda|pursuant|under|regarding|concerning|with\s+respect|in\s+accordance|in\s+relation)\b/i;
const BYLAW_WORD = /\bBylaws?\b/i;
const PLANNING_FILE = /\b(TUP|DVP|DP|Z|RZ|OCP|ALR|LLP|REZ|SUB)[ -]?(\d{2})-(\d{2,5}[A-Z]?)\b/gi;
const STAGE: Record<string, string> = {
  first: "first",
  "1st": "first",
  second: "second",
  "2nd": "second",
  third: "third",
  "3rd": "third",
};

/** One line, with the OCR join "THATCouncil" opened. Digits and punctuation are never changed. */
export function tidy(text: string | null | undefined): string {
  return (text ?? "")
    .split(/\s+/)
    .filter(Boolean)
    .join(" ")
    .replace(/\bTHAT(?=Council\b)/g, "THAT ");
}

export function resultOf(outcome: string | null | undefined): string | null {
  const found = new RegExp(OUTCOME.source).exec((outcome ?? "").split(/\s+/).join(" "));
  return found ? (found[1] ?? found[2]).toUpperCase().split(/\s+/).join(" ") : null;
}

/** Bylaw numbers and planning files named in a passage, in order, without city-wide bylaws. */
export function instruments(text: string | null | undefined): string[] {
  const source = text ?? "";
  const found: [number, string][] = [];
  const numbers = new Set<string>();
  for (const m of source.matchAll(/\bBylaws?\s+(?:Nos?\.?\s*)?(\d+(?:-\d+)?)/gi)) numbers.add(m[1]);
  for (const m of source.matchAll(/\bBylaws?\s+Nos\.?\s+(\d+(?:\s*(?:,|&|and)\s*\d+)*)/gi))
    for (const n of m[1].match(/\d+/g) ?? []) numbers.add(n);
  for (const number of numbers) {
    if (CITY_WIDE.has(number)) continue;
    const at = new RegExp("\\b" + number.replace(/[-]/g, "\\-") + "\\b").exec(source);
    found.push([at ? at.index : source.length, "Bylaw " + number]);
  }
  for (const m of source.matchAll(PLANNING_FILE))
    found.push([m.index, `${m[1].toUpperCase()} ${m[2]}-${m[3].toUpperCase()}`]);
  const seen: string[] = [];
  for (const [, name] of found.sort((a, b) => a[0] - b[0] || a[1].localeCompare(b[1])))
    if (!seen.includes(name)) seen.push(name);
  return seen;
}

function stagesOf(clause: string): string[] {
  const stages = new Set<string>();
  for (const match of clause.matchAll(READING))
    for (const word of match[0].match(/\b(first|second|third|1st|2nd|3rd|three)\b/gi) ?? [])
      for (const stage of word.toLowerCase() === "three" ? ["first", "second", "third"] : [STAGE[word.toLowerCase()]])
        stages.add(stage);
  return ["first", "second", "third"].filter((s) => stages.has(s));
}

function kindOf(clause: string): [string, string[]] {
  const bylaw = BYLAW_WORD.exec(clause);
  if (RESCIND.test(clause)) return ["rescinded", stagesOf(clause)];
  if (REPEAL.test(clause)) return ["repealed", []];
  const stages = stagesOf(clause);
  const adopt = ADOPT.exec(clause);
  if (adopt && bylaw) {
    const adoptEnd = adopt.index + adopt[0].length;
    const between = adoptEnd <= bylaw.index ? clause.slice(adoptEnd, bylaw.index) : "";
    if (!NOT_THE_BYLAW.test(between) && (adopt.index < bylaw.index || /\bbe\s+(?:finally\s+)?adopted\b/i.test(clause)))
      return ["adopted", stages];
  }
  if (stages.length) return ["reading", stages];
  if (RENEW.test(clause)) return ["renewed", []];
  if (ISSUE.test(clause)) return ["issued", []];
  return ["other", []];
}

function firstIndex(clause: string, patterns: RegExp[]): number | null {
  for (const pattern of patterns) {
    const found = new RegExp(pattern.source, pattern.flags.replace("g", "")).exec(clause);
    if (found) return found.index;
  }
  return null;
}

/** Spans of a motion's clauses in `tidy` text: split at ";", "AND THAT" and numbered list items. */
export function clauses(text: string): [number, number][] {
  const spans: [number, number][] = [];
  let start = 0;
  for (const match of text.matchAll(CLAUSE)) {
    spans.push([start, match.index]);
    start = match[0].trim() ? match.index + match[0].length : match.index;
  }
  spans.push([start, text.length]);
  const out: [number, number][] = [];
  for (let [a, b] of spans) {
    while (a < b && " ;".includes(text[a])) a++;
    while (b > a && " ;".includes(text[b - 1])) b--;
    if (b > a) out.push([a, b]);
  }
  return out;
}

/** Every atomic claim a motion supports about a named instrument, each with the clause that states it. */
export function atomicClaims(text: string | null | undefined, result: string | null | undefined): AtomicClaim[] {
  const body = tidy(text);
  const outcome = (result ?? "").trim().toUpperCase() || null;
  const claims: AtomicClaim[] = [];
  for (const [start, end] of clauses(body)) {
    const clause = body.slice(start, end);
    const named = instruments(clause);
    if (!named.length) continue;
    const [kind, stages] = kindOf(clause);
    const action = firstIndex(clause, [ADOPT, READING, RESCIND, REPEAL, RENEW, ISSUE]);
    const proposes = PROPOSES.exec(clause);
    const proposed = Boolean(proposes && (action === null || proposes.index < action));
    const condition = (kind === "issued" || kind === "renewed" ? PERMIT_CONDITION : CONDITION).exec(clause);
    const conditional = Boolean(condition && kind !== "other");
    if (kind === "other" && !proposed) continue;
    claims.push({
      kind: (proposed ? "proposed" : kind) as ClaimKind,
      proposes: proposed && kind !== "other" ? kind : null,
      stages,
      instruments: named,
      result: outcome,
      decided: PASSED.has(outcome ?? "") && !proposed && !conditional && kind !== "other",
      defeated: FAILED.has(outcome ?? ""),
      conditional,
      quote: conditional ? clause.slice(0, condition!.index).replace(/[ ,]+$/, "") : clause,
      start,
      end: conditional ? start + condition!.index : end,
    });
    if (conditional)
      claims.push({
        kind: "condition",
        proposes: null,
        stages: [],
        instruments: named,
        result: outcome,
        decided: false,
        defeated: false,
        conditional: false,
        quote: clause.slice(condition!.index),
        start: start + condition!.index,
        end,
      });
  }
  return claims;
}

/**
 * Formal motions in a minutes passage: the operative words and the printed outcome. Works on layout text and on
 * text flattened to one line. An outcome with nothing operative before it has `body` null, so it is counted as
 * unread and never taken for a decision.
 */
export function decisionBlocks(text: string | null | undefined): DecisionBlock[] {
  const source = text ?? "";
  const blocks: DecisionBlock[] = [];
  let floor = 0;
  for (const outcome of source.matchAll(OUTCOME)) {
    const segment = source.slice(floor, outcome.index);
    let start: number | null = null;
    const seconders = [...segment.matchAll(SECONDED)];
    if (seconders.length) {
      const last = seconders[seconders.length - 1];
      start = last.index + last[0].length;
    } else {
      const operative = OPERATIVE.exec(segment);
      if (operative) start = operative.index;
    }
    const raw = start === null ? "" : segment.slice(start);
    const body = raw.trim() || null;
    const end = outcome.index + outcome[0].length;
    blocks.push(
      body
        ? {
            body,
            result: resultOf(outcome[0]),
            start: floor + start! + (raw.length - raw.trimStart().length),
            end,
            outcome_quote: outcome[0],
          }
        : { body: null, result: resultOf(outcome[0]), start: outcome.index, end, outcome_quote: outcome[0] },
    );
    floor = end;
  }
  return blocks;
}

export type RecordDecision = AtomicClaim & { blockStart: number; passage: string };

/** The decided and proposed claims in a record's text about one instrument, with the passage that proves each. */
export function decisionsIn(text: string, instrument?: string): RecordDecision[] {
  const out: RecordDecision[] = [];
  for (const block of decisionBlocks(text)) {
    if (!block.body) continue;
    for (const claim of atomicClaims(block.body, block.result))
      if (!instrument || claim.instruments.includes(instrument))
        out.push({ ...claim, blockStart: block.start, passage: text.slice(block.start, block.end) });
  }
  return out;
}

const OUTCOMES: Record<string, ClaimKind[]> = {
  adopted: ["adopted"],
  reading: ["reading"],
  approved: ["issued", "renewed"],
  defeated: ["adopted", "reading", "issued", "renewed"],
};

/**
 * Whether a quoted passage from minutes or a motion record proves, by rule alone, that Council took a step on a
 * named bylaw or file: the quote must hold the operative words, the instrument and the printed result together.
 * Returns the claim that proves it, "proposes" when the quote only carries a proposal, or null when the rules
 * cannot say (then a model may still judge it). Never used for a bylaw copy or a transcript.
 */
export function legislativeProof(
  quote: string,
  claim: { outcome: string; action: string },
): { verdict: "states"; proof: AtomicClaim } | { verdict: "only_proposes" } | null {
  const kinds = OUTCOMES[claim.outcome];
  const named = instruments(claim.action);
  if (!kinds || !named.length) return null;
  const blocks = decisionBlocks(quote).filter((b) => b.body);
  // A quote taken from a motion record carries "| RESULT: CARRIED" after the wording.
  const motion = /^(.*?)\s*\|\s*RESULT:\s*([A-Za-z ]+?)\s*(?:\||$)/s.exec(quote);
  const candidates = [
    ...blocks.flatMap((b) => atomicClaims(b.body, b.result)),
    ...(motion ? atomicClaims(motion[1], motion[2]) : []),
  ].filter((c) => named.some((n) => c.instruments.includes(n)));
  const wantDefeat = claim.outcome === "defeated";
  const proof = candidates.find(
    (c) =>
      kinds.includes(c.kind) &&
      (wantDefeat ? c.defeated && !c.proposes : c.decided) &&
      // "Council gave Bylaw X third reading" is not proved by a first reading.
      (c.kind !== "reading" || requestedStages(claim.action).every((s) => c.stages.includes(s))),
  );
  if (proof) return { verdict: "states", proof };
  if (candidates.some((c) => c.kind === "proposed" && kinds.includes((c.proposes ?? "") as ClaimKind)))
    return { verdict: "only_proposes" };
  return null;
}

function requestedStages(action: string): string[] {
  return stagesOf(action);
}
