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

export const RULE_VERSION = "legislative-decisions-v4";

export type ClaimKind =
  | "proposed"
  | "reading"
  | "adopted"
  | "rescinded"
  | "repealed"
  | "issued"
  | "renewed"
  | "consent"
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
  /** The minutes disagree with themselves about this step (a FIRST READING heading over a motion to adopt). Never proof. */
  conflict: string | null;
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
  /** The stage the minutes print in the heading over this motion, when they print one. */
  heading: HeadingStage | null;
};
export type HeadingStage = {
  label: string;
  adoption: boolean;
  stages: string[];
  /** The bylaws the heading names. When it names some and none is the motion's, it is not that motion's heading. */
  bylaws: string[];
};

const PASSED = new Set(["CARRIED", "CARRIED UNANIMOUSLY", "PASSED", "ADOPTED"]);
const FAILED = new Set(["DEFEATED", "NOT CARRIED"]);
// Zoning Bylaw No. 300 and the like say which rules apply, not which application is decided.
const CITY_WIDE = new Set(["300", "1000", "500", "1200", "2200", "1160", "1250", "33", "34", "209"]);

// An outcome is recognised by how it is printed, never by the word alone: prose such as "carried forward" is not an
// outcome. Four printed forms count: upper case (CARRIED.), mixed case after "Motion" (minutes since 2023), mixed
// case in bold (**Carried.**, the Markdown minutes of 2013 to 2016), and mixed case alone on its line.
const ANY_CASE = "(?:C(?:ARRIED|arried)(?:\\s+U(?:NANIMOUSLY|nanimously))?|N(?:OT|ot)\\s+C(?:ARRIED|arried)|D(?:EFEATED|efeated))";
const OUTCOME = new RegExp(
  `\\*\\*\\s*(?:Motion\\s+)?(${ANY_CASE})\\.?\\s*\\*\\*|` +
    "(?:Motion\\s+)?(CARRIED(?:\\s+UNANIMOUSLY)?|NOT\\s+CARRIED|DEFEATED|WITHDRAWN|TABLED)\\b|" +
    "\\bMotion\\s+(Carried(?:\\s+Unanimously)?|Not\\s+Carried|Defeated)\\b|" +
    "^[ \\t]*(Carried(?:\\s+Unanimously)?|Not\\s+Carried|Defeated)\\.?[ \\t]*$",
  "gm",
);
const SECONDED =
  /(?:SE[CG]ONDED|Seconded)(?:\s+(?:BY|by))?\s*[:;]\s*(?:\*\*)?\s*(?:(?:(?:ACTING|Acting)\s+)?(?:COUNCILLOR|Councillor|MAYOR|Mayor)\s+)?[A-Z][A-Za-z'’.-]+/g;
const OPERATIVE = /\bTHAT\s*(?=Council\b)|\bThat\s+(?=Council\b)|\bTHAT\b/;
// Property verification reads the original line layout. These are
// printed outcome conventions, not synonyms for a council action. Do
// not promote a prose sentence such as "the motion carried forward"
// (or a quote discussing another motion) into a recorded vote.
const CASED = (v:string) => [...v].map(c=>/[A-Za-z]/.test(c)?"["+c.toUpperCase()+c.toLowerCase()+"]":c).join("");
const PRINTED_RESULT = ["CARRIED UNANIMOUSLY","NOT CARRIED","CARRIED","DEFEATED","WITHDRAWN","TABLED","APPROVED"]
  .map(v=>CASED(v).replace(/ /g,"[ \\t]+")).join("|");
const PROPERTY_OUTCOME = new RegExp(
  `^[ \\t]*(?:\\*\\*[ \\t]*)?(?:${CASED("Motion")}[ \\t]+)?(${PRINTED_RESULT})[ \\t]*(?:\\.?[ \\t]*\\*\\*)?\\.?[ \\t]*\\r?$|` +
  `\\*\\*[ \\t]*(?:${CASED("Motion")}[ \\t]+)?(${PRINTED_RESULT})\\.?[ \\t]*\\*\\*|` +
  // Some imported records have no line breaks. Preserve their explicit
  // all-capital terminal result format, but not an arbitrary prose word.
  "(?:\\bMotion[ \\t]+)?\\b(CARRIED[ \\t]+UNANIMOUSLY|NOT[ \\t]+CARRIED|CARRIED|DEFEATED|WITHDRAWN|TABLED|APPROVED)(?=\\.|[ \\t]*\\||[ \\t]*$|[ \\t]+(?:BYLAW NO\\.|MOVED BY|MOTION:))",
  "gm",
);
const PROPERTY_OPERATIVE_LINE = /^[ \t]*(?:\*{0,2}[ \t]*)?that\b/im;
const PROPERTY_OPERATIVE_INLINE = /\bthat\s*(?=Council\b|the\s+(?:Committee|Board|Commission)\b)/i;
const PROPERTY_SECONDED = new RegExp(SECONDED.source,"gi");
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
// "after adoption of Bylaw 2143", "within one year of adoption of Bylaw 2028", "prior to Bylaw Adoption": adoption as a
// point in time or a condition. The clause refers to a step; it does not take it.
const ADOPTION_REFERENCE =
  /\b(?:after|before|following|upon|until|since|pending|prior\s+to|subsequent\s+to|(?:at\s+)?the\s+time\s+of|date\s+of|as\s+of|(?:days?|weeks?|months?|years?)\s+(?:of|from|after|following)|condition\s+of)\s+(?:the\s+)?(?:final\s+)?(?:bylaw\s+)?(?:adoption|adopting)\b/gi;
// The noun takes the step only when Council gives it ("give final reading and adoption to Bylaw X"). Elsewhere it
// names the step: "approve the agenda with the addition of item 12.5 adoption of Bylaw No. 2276" adopts nothing.
const GIVEN = /\b(?:give[sn]?|giving|gave|grant(?:s|ed|ing)?|receive[sd]?)\b[^;]*$/i;
// Council consenting to another body's bylaw ("consent to the Capital Regional District Board adopting Bylaw No. 4719")
// is a decision to consent. The bylaw is the other body's, and Council adopts nothing.
const CONSENT = /\bconsent(?:s|ed|ing)?\b/i;
const OTHER_BODY =
  /\b(?:CRD|Capital\s+Regional\s+District|Regional\s+(?:District|Board)|School\s+District|Province|Provincial|Minister)\b[^;]{0,40}?\badopt(?:ing|s|ed|ion)?\b|\badopt(?:ion|ed|ing)\s+(?:of\s+)?(?:by\s+)?(?:the\s+)?(?:CRD|Capital\s+Regional\s+District|Regional\s+(?:District|Board))\b|\b(?:CRD|Capital\s+Regional\s+District|Regional\s+District)\s+Bylaws?\b/i;
// An amending bylaw's title names the bylaw it amends first: "Elections Bylaw No. 1819, Amendment No. 2, Bylaw
// No. 2267" is Bylaw 2267. The parent is not decided, and neither is one named after "Amendment No. 1 to".
const PARENT_BEFORE =
  /\bBylaws?\s+(?:No\.?\s*)?(\d+)\s*,?\s*(?:\d{4}\s*,?\s*)?\(?\s*Amendment\b(?!\s+(?:Bylaw\s+)?(?:No\.?\s*\d+\s+)?(?:to|of)\b)(?:(?!\band\b)[^;]){0,120}?\bBylaws?\s+(?:No\.?\s*)?\d/gi;
const PARENT_AFTER =
  /\bAmendment(?:\s+Bylaw)?(?:\s+No\.?\s*\d+)?\s+(?:to|of)\s+(?:the\s+)?[^;,]{0,80}?\bBylaws?\s+(?:No\.?\s*)?(\d+)/gi;
// The stage a minutes heading prints over a motion: "(FIRST READING)", "(SECOND AND THIRD READING)", "(ADOPTION)".
// Scanned minutes join words: "(SECOND, THIRD READINGS ANDADOPTION)" prints adoption too.
const ORDINAL = "(?:FIRST|SECOND|THIRD|1ST|2ND|3RD)";
const HEADING_STAGE = new RegExp(
  `\\b${ORDINAL}(?:\\s*(?:,|AND|&)\\s*(?:AND\\s+)?${ORDINAL})*\\s+READINGS?\\b|(?:\\b|(?<=AND))(?:FINAL\\s+)?ADOPTION\\b|` +
    "\\((?:(?:[Ff]irst|[Ss]econd|[Tt]hird)(?:\\s*(?:,|and|&)\\s*(?:and\\s+)?(?:[Ff]irst|[Ss]econd|[Tt]hird))*\\s+[Rr]eadings?|(?:[Ff]inal\\s+)?[Aa]doption)\\)",
  "g",
);
const MOVED = /\b(?:MOVED|Moved)(?:\s+(?:BY|by))?\s*[:;]/g;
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
  const found = new RegExp(OUTCOME.source, "m").exec((outcome ?? "").split(/\s+/).join(" "));
  return found ? found.slice(1).find(Boolean)!.toUpperCase().split(/\s+/).join(" ") : null;
}

/** Every bylaw number a passage prints, and those it names only as the bylaw being amended. */
export function bylawNumbers(source: string): { numbers: Set<string>; parents: Set<string> } {
  const numbers = new Set<string>();
  for (const m of source.matchAll(/\bBylaws?\s+(?:Nos?\.?\s*)?(\d+(?:-\d+)?)/gi)) numbers.add(m[1]);
  for (const m of source.matchAll(/\bBylaws?\s+Nos\.?\s+(\d+(?:\s*(?:,|&|and)\s*\d+)*)/gi))
    for (const n of m[1].match(/\d+/g) ?? []) numbers.add(n);
  const parents = new Set<string>();
  for (const pattern of [PARENT_BEFORE, PARENT_AFTER]) for (const m of source.matchAll(pattern)) parents.add(m[1]);
  return { numbers, parents };
}

/** Bylaw numbers and planning files named in a passage, in order, without city-wide bylaws. */
export function instruments(text: string | null | undefined): string[] {
  const source = text ?? "";
  const found: [number, string][] = [];
  const { numbers, parents } = bylawNumbers(source);
  for (const number of numbers) {
    // One- and two-digit numbers in a title are a series or amendment number ("Establishment Bylaw No. 1, 1990,
    // Amendment Bylaw No. 5, 2025"), or a parent bylaw; no decision is tracked under them.
    if (CITY_WIDE.has(number) || parents.has(number) || number.split("-")[0].length < 3) continue;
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

/** The first wording that adopts, ignoring adoption named only as a time or a condition. */
function adopts(clause: string): RegExpMatchArray | null {
  const references = [...clause.matchAll(ADOPTION_REFERENCE)].map((m) => [m.index, m.index + m[0].length]);
  for (const m of clause.matchAll(new RegExp(ADOPT.source, "gi")))
    if (!references.some(([a, b]) => a <= m.index && m.index < b)) return m;
  return null;
}

function kindOf(clause: string): [string, string[]] {
  const bylaw = BYLAW_WORD.exec(clause);
  if (ADOPT.test(clause) && (CONSENT.test(clause) || OTHER_BODY.test(clause)))
    return [CONSENT.test(clause) ? "consent" : "other", []];
  if (RESCIND.test(clause)) return ["rescinded", stagesOf(clause)];
  if (REPEAL.test(clause)) return ["repealed", []];
  const stages = stagesOf(clause);
  const adopt = adopts(clause);
  if (adopt && bylaw) {
    const adoptEnd = adopt.index! + adopt[0].length;
    const between = adoptEnd <= bylaw.index ? clause.slice(adoptEnd, bylaw.index) : "";
    if (!NOT_THE_BYLAW.test(between) && (adopt.index! < bylaw.index || /\bbe\s+(?:finally\s+)?adopted\b/i.test(clause)))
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
    let [kind, stages] = kindOf(clause);
    const adopt = adopts(clause);
    const action = adopt ? adopt.index! : firstIndex(clause, [READING, RESCIND, REPEAL, RENEW, ISSUE]);
    const proposes = PROPOSES.exec(clause);
    const proposed = Boolean(proposes && (action === null || proposes.index < action));
    if (kind === "adopted" && !proposed && adopt && adopt[0].toLowerCase().endsWith("adoption") && !GIVEN.test(clause.slice(0, adopt.index)))
      kind = stages.length ? "reading" : "other";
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
      conflict: null,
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
        conflict: null,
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
export function decisionBlocks(text: string | null | undefined, layout: "legacy" | "property" = "legacy"): DecisionBlock[] {
  const source = text ?? "";
  const blocks: DecisionBlock[] = [];
  let floor = 0;
  const property = layout === "property";
  for (const outcome of source.matchAll(property ? PROPERTY_OUTCOME : OUTCOME)) {
    const segment = source.slice(floor, outcome.index);
    let start: number | null = null;
    const seconders = [...segment.matchAll(property ? PROPERTY_SECONDED : SECONDED)];
    if (seconders.length) {
      const last = seconders[seconders.length - 1];
      start = last.index + last[0].length;
      if (property) {
        const tail = segment.slice(start);
        const operative = PROPERTY_OPERATIVE_LINE.exec(tail) ?? PROPERTY_OPERATIVE_INLINE.exec(tail);
        if (operative) start += operative.index;
      }
    } else {
      const operative = property
        ? PROPERTY_OPERATIVE_LINE.exec(segment) ?? PROPERTY_OPERATIVE_INLINE.exec(segment) ?? OPERATIVE.exec(segment)
        : OPERATIVE.exec(segment);
      if (operative) start = operative.index;
    }
    const raw = start === null ? "" : segment.slice(start);
    const body = raw.trim() || null;
    const end = outcome.index + outcome[0].length;
    const moved = start === null ? [] : [...segment.slice(0, start).matchAll(MOVED)];
    const result = property ? outcome.slice(1).find(Boolean)?.toUpperCase().replace(/\s+/g," ") ?? null : resultOf(outcome[0]);
    // "Approved" standing on its own is also a staff sign-off.
    // Accept that ambiguous marker only in an actual moved/seconded
    // resolution frame, not after a recommendation and signature.
    if (property && result==="APPROVED" && (!moved.length || !seconders.length)) { floor=end; continue; }
    blocks.push(
      body
        ? {
            body,
            result,
            start: floor + start! + (raw.length - raw.trimStart().length),
            end,
            outcome_quote: outcome[0],
            heading: headingStage(segment.slice(0, moved.length ? moved[moved.length - 1].index : start!)),
          }
        : { body: null, result, start: outcome.index, end, outcome_quote: outcome[0], heading: null },
    );
    floor = end;
  }
  return blocks;
}

/** The stages printed in the heading over a motion, or null when it prints none. */
export function headingStage(heading: string): HeadingStage | null {
  const labels = [...heading.matchAll(HEADING_STAGE)].map((m) =>
    m[0].replace(/^\(|\)$/g, "").split(/\s+/).filter(Boolean).join(" ").toUpperCase(),
  );
  if (!labels.length) return null;
  const label = [...new Set(labels)].join(" / ");
  const stages = stagesOf(labels.filter((text) => text.includes("READING")).join(" ").toLowerCase());
  return { label, adoption: label.includes("ADOPTION"), stages, bylaws: instruments(heading).filter((name) => name.startsWith("Bylaw ")) };
}

/**
 * A block's atomic claims, checked against the heading the minutes print over it. A heading that says FIRST READING
 * over a carried motion to adopt is a conflict in the record. Neither line is taken as proof: the claim keeps both,
 * is not `decided`, and goes to a person.
 */
export function blockClaims(block: DecisionBlock): AtomicClaim[] {
  return againstHeading(atomicClaims(block.body, block.result), block.heading);
}

/**
 * A motion row's atomic claims, checked against the stage its agenda item's title prints. The row holds only the
 * motion's words, so a title ending "(FIRST READING)" over "That Council adopt Bylaw No. 1596" is the same
 * contradiction as in the minutes, and is marked the same way.
 */
export function motionClaims(text: string | null | undefined, result: string | null | undefined, title: string | null | undefined): AtomicClaim[] {
  return againstHeading(atomicClaims(text, result), headingStage(title ?? ""));
}

function againstHeading(claims: AtomicClaim[], heading: HeadingStage | null): AtomicClaim[] {
  if (!heading) return claims;
  for (const claim of claims) {
    // A heading that names only other bylaws is not this motion's heading: the text between them was lost, or the
    // minutes misprint a number. It says nothing about the stage of the bylaw the motion names.
    if (heading.bylaws.length && !heading.bylaws.some((name) => claim.instruments.includes(name))) continue;
    const disagrees =
      (claim.kind === "adopted" && !heading.adoption) ||
      (claim.kind === "reading" &&
        (heading.adoption ? !heading.stages.length : !claim.stages.some((s) => heading.stages.includes(s))));
    if (disagrees) {
      claim.conflict = `the heading over this motion says ${heading.label}`;
      claim.decided = false;
    }
  }
  return claims;
}

/**
 * A heading that names one of `names` over a motion whose adoption or reading names only other bylaws ("l) Bylaw
 * No. 1576 … (First Reading)" over "That Council adopt Bylaw No. 1561."). Such a passage records no step on the
 * heading's bylaw: text was lost between the two, or one number is misprinted, and the rules cannot tell which.
 * Null when any motion among the blocks names one of `names`; the other rules read that.
 */
export function headingOverAnotherBylaw(blocks: DecisionBlock[], names: string[]): { heading: string[]; motion: string[] } | null {
  const read = blocks.filter((block) => block.body).map((block) => ({ block, claims: blockClaims(block) }));
  if (!names.length || read.some(({ claims }) => claims.some((claim) => claim.instruments.some((name) => names.includes(name))))) return null;
  for (const { block, claims } of read) {
    const heading = block.heading?.bylaws ?? [];
    const steps = claims.filter((claim) => claim.kind === "adopted" || claim.kind === "reading");
    const motion = [...new Set(steps.flatMap((claim) => claim.instruments).filter((name) => name.startsWith("Bylaw ")))];
    if (heading.some((name) => names.includes(name)) && motion.length && !motion.some((name) => heading.includes(name)))
      return { heading: heading.filter((name) => names.includes(name)), motion };
  }
  return null;
}

/** The first line of an item or motion record as the tools print it; what follows the colon is the item's title. */
const RECORD_TITLE = /^(?:Agenda item \d+:|Motion at .*?, agenda item \d+:|ITEM \d+ \([^)]*\):|MOTION \d+ \([^)]*\):.*?\bIts agenda item:)(.*)$/;

/** The agenda item title a record's first line carries, or null when the line is not an item's or a motion's. */
export function recordTitle(firstLine: string): string | null {
  return RECORD_TITLE.exec(firstLine)?.[1] ?? null;
}

export type RecordDecision = AtomicClaim & { blockStart: number; passage: string };

/** The decided and proposed claims in a record's text about one instrument, with the passage that proves each. */
export function decisionsIn(text: string, instrument?: string): RecordDecision[] {
  const out: RecordDecision[] = [];
  for (const block of decisionBlocks(text)) {
    if (!block.body) continue;
    for (const claim of blockClaims(block))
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
/** Outcomes that are a legislative step by definition: where the rules can read the quote, their "no" is final. */
const LEGISLATIVE = new Set(["adopted", "reading", "defeated"]);
/** Something else a statement says happened, beyond the step itself: a registration, a sale, an agreement signed. */
const OTHER_ACT =
  /\b(?:regist\w+|deposit\w*|execut\w+|sign(?:ed|ing|s)\b|sold\b|sell\w*|sale\b|transferr?\w*|clos(?:ed|ing)\b|subdivi\w+|consolidat\w+|effective\b|in\s+force|into\s+(?:force|effect)|took\s+effect|approv\w+|authoriz\w+|direct\w+|receiv\w+|complet\w+|paid\b|pay(?:s|ing|ment)?\b|construct\w+|built\b|issu\w+|renew\w+|rescind\w*|repeal\w*|hearing)\b/i;

export type RuleProof =
  | {
      verdict: "states";
      proofs: AtomicClaim[];
      /** Exactly what the quote proves, in plain words. Nothing else in the claim is verified. */
      statement: string;
      /** Parts of the claim the quote does not prove: another bylaw, another step, something else that happened. */
      unproved: string[];
    }
  | { verdict: "only_proposes" }
  | { verdict: "does_not_state"; reason: string }
  | null;

const listOf = (names: string[]) => (names.length > 1 ? names.slice(0, -1).join(", ") + " and " + names[names.length - 1] : names[0]);
const stageWords = (stages: string[]) => (stages.length ? listOf(stages) + " reading" : "a reading");

function statementOf(proofs: { claim: AtomicClaim; names: string[] }[], defeated: boolean): string {
  return proofs
    .map(({ claim, names }) => {
      const subject = listOf(names);
      if (defeated)
        return `Council defeated a motion ${claim.kind === "adopted" ? "to adopt" : claim.kind === "reading" ? `to give ${stageWords(claim.stages)} to` : "on"} ${subject}.`;
      if (claim.kind === "adopted") return `Council adopted ${subject}.`;
      if (claim.kind === "reading") return `Council gave ${subject} ${stageWords(claim.stages)}.`;
      if (claim.kind === "renewed") return `Council renewed ${subject}.`;
      return `Council approved issuing ${subject}.`;
    })
    .join(" ");
}

/** What a claim asserts beyond the steps its proofs establish. Titles, quoted names and brackets are set aside first. */
function extraAssertions(claim: { outcome: string; action: string }, proofs: AtomicClaim[]): string[] {
  const bare = claim.action
    .replace(/[“"][^”"]*[”"]/g, " ")
    .replace(/\([^)]*\)/g, " ")
    .replace(/(?:\b[A-Z][\w'’&-]*,?\s+){1,12}(?=Bylaws?\b)/g, " ");
  const kinds = new Set(proofs.map((p) => p.kind));
  const out: string[] = [];
  if (claim.outcome !== "defeated") {
    if (!kinds.has("adopted") && /\badopt(?:ed|s|ion)?\b/i.test(bare)) out.push("the adoption it also names");
    if (!kinds.has("reading") && stagesOf(bare).length) out.push("the readings it also names");
  }
  const acts = bare.replace(kinds.has("issued") || kinds.has("renewed") ? /\b(?:issu\w+|renew\w+|approv\w+|authoriz\w+)\b/gi : /$^/g, " ");
  const other = OTHER_ACT.exec(acts);
  if (other) out.push(`what it says beyond the step ("${other[0]}")`);
  return out;
}

/**
 * Whether a quoted passage from minutes or a motion record proves, by rule alone, that Council took a step on the
 * bylaws or files a claim names. The quote must hold the operative words, the instrument and the printed result.
 *
 * "states" proves only `statement`: every instrument the claim names is checked on its own, and whatever else the
 * claim says (`unproved`) is not verified. "does_not_state" is final for an adoption, a reading or a defeat: the
 * rules read the quote and it does not record that step (Council consented to another body's bylaw, named adoption
 * as a deadline, attached a condition, the minutes' heading contradicts the motion, or the heading names the claim's
 * bylaw over a motion on another), so no model is asked.
 * Null means the rules cannot read the quote (no printed result, or the bylaw is not named in it) and a model may
 * judge it. `record` is the whole record the quote is from: a heading outside the quote still counts, and so does
 * the stage in the agenda item's title at the head of an item or motion record. `itemTitle` is that title when the
 * record's text does not carry it.
 * Never used for a bylaw copy or a transcript.
 */
export function legislativeProof(quote: string, claim: { outcome: string; action: string }, record?: string, itemTitle?: string | null): RuleProof {
  const kinds = OUTCOMES[claim.outcome];
  const named = instruments(claim.action);
  if (!kinds || !named.length) return null;
  const blocks = decisionBlocks(quote).filter((b) => b.body);
  // A quote taken from a motion record carries "| RESULT: CARRIED" after the wording.
  const motion = /^(.*?)\s*\|\s*RESULT:\s*([A-Za-z ]+?)\s*(?:\||$)/s.exec(quote);
  if (!blocks.length && !motion) return null;
  const candidates = [...blocks.flatMap(blockClaims), ...(motion ? atomicClaims(motion[1], motion[2]) : [])];
  if (record) {
    const conflicts = decisionBlocks(record).flatMap((b) => (b.body ? blockClaims(b) : [])).filter((c) => c.conflict);
    for (const c of candidates) {
      const same = conflicts.find((r) => r.kind === c.kind && r.quote === c.quote && r.instruments.join() === c.instruments.join());
      if (same) Object.assign(c, { conflict: same.conflict, decided: false });
    }
    // A motion row or an agenda item is read under its item's title, which prints the stage too ("... (FIRST
    // READING)"). The quote never holds that line, so it is taken from the head of the record.
    const title = recordTitle(record.split("\n", 1)[0]);
    if (title) againstHeading(candidates.filter((c) => !c.conflict), headingStage(title));
  }
  // The same title, when a tool returns it beside the text: an item's motions read on their own, or a later page.
  if (itemTitle) againstHeading(candidates.filter((c) => !c.conflict), headingStage(itemTitle));
  const wantDefeat = claim.outcome === "defeated";
  const stages = stagesOf(claim.action);
  const proves = (c: AtomicClaim, name: string) =>
    c.instruments.includes(name) &&
    kinds.includes(c.kind) &&
    !c.conflict &&
    (wantDefeat ? c.defeated && !c.proposes : c.decided) &&
    // "Council gave Bylaw X third reading" is not proved by a first reading.
    (c.kind !== "reading" || stages.every((s) => c.stages.includes(s)));
  const found = named.map((name) => ({ name, claim: candidates.find((c) => proves(c, name)) }));
  const proven = found.filter((f): f is { name: string; claim: AtomicClaim } => !!f.claim);
  if (proven.length) {
    const proofs = [...new Set(proven.map((p) => p.claim))];
    return {
      verdict: "states",
      proofs,
      statement: statementOf(proofs.map((c) => ({ claim: c, names: proven.filter((p) => p.claim === c).map((p) => p.name) })), wantDefeat),
      unproved: [
        ...found.filter((f) => !f.claim).map((f) => `${f.name}, which the quote does not record this step on`),
        ...extraAssertions(claim, proofs),
      ],
    };
  }
  const about = candidates.filter((c) => named.some((n) => c.instruments.includes(n)));
  if (about.some((c) => c.kind === "proposed" && kinds.includes((c.proposes ?? "") as ClaimKind))) return { verdict: "only_proposes" };
  // The rules are final only where the motion's own wording names the bylaw. When just a heading names it ("Bylaw
  // No. 1748 (ADOPTION)" over "That the bylaw be adopted"), or the quote is about another bylaw, a reader judges.
  const wording = [...blocks.map((b) => b.body), motion?.[1]].join(" ");
  if (!LEGISLATIVE.has(claim.outcome)) return null;
  // "Elections Bylaw No. 1819, Amendment No. 2, Bylaw No. 2267": the motion acts on 2267. Nothing is decided about 1819.
  const printed = bylawNumbers(wording);
  if (!about.length && named.some((n) => printed.parents.has(n.replace("Bylaw ", ""))))
    return { verdict: "does_not_state", reason: "The quoted motion names this bylaw only as the one being amended. The step is taken on the amending bylaw." };
  // "l) Bylaw No. 1576 … (First Reading)" over "That Council adopt Bylaw No. 1561. Carried.": the heading names the
  // claim's bylaw and the motion acts on another. Read from the quote, or from the record when the quote is the
  // motion alone. The passage records no step on the heading's bylaw, whichever of the two numbers is wrong.
  const located = record ? decisionBlocks(record).filter((r) => r.body && blocks.some((b) => tidy(b.body) === tidy(r.body))) : [];
  const misheaded = about.length ? null : (headingOverAnotherBylaw(blocks, named) ?? headingOverAnotherBylaw(located, named));
  if (misheaded)
    return {
      verdict: "does_not_state",
      reason: `The heading over the quoted motion names ${listOf(misheaded.heading)} and the motion is on ${listOf(misheaded.motion)}. The passage records no step on ${listOf(misheaded.heading)}.`,
    };
  if (!instruments(wording).some((n) => named.includes(n))) return null;
  const same = about.filter((c) => kinds.includes(c.kind) && (c.kind !== "reading" || stages.every((s) => c.stages.includes(s))));
  const conflict = same.find((c) => c.conflict);
  return {
    verdict: "does_not_state",
    reason: conflict
      ? `The record disagrees with itself: ${conflict.conflict}, and the motion under it says otherwise. An editor has to settle it.`
      : about.some((c) => c.kind === "consent")
        ? "Council consented to another body's bylaw. It did not adopt one."
        : same.some((c) => c.conditional)
          ? "The quoted motion makes this step conditional."
          : same.length
            ? "The quoted motion does not print a result that passes this step."
            : about.length
              ? "The quoted motion takes a different step on this bylaw or file."
              : "The quoted motion names this bylaw or file without taking the step on it.",
  };
}
