/**
 * Motion result normalization utilities.
 *
 * Maps the 11 raw motion result values from the database
 * to 4 display categories with consistent styling.
 */

export type MotionOutcome = "passed" | "failed" | "tabled" | "withdrawn";

/**
 * Maps uppercase raw result strings to their normalized outcome category.
 */
export const RESULT_MAP: Record<string, MotionOutcome> = {
  CARRIED: "passed",
  PASSED: "passed",
  "CARRIED UNANIMOUSLY": "passed",
  "CARRIED (AS AMENDED)": "passed",
  "CARRIED AS AMENDED": "passed",
  AMENDED: "passed",
  CARRRIED: "passed", // known typo in database
  DEFEATED: "failed",
  FAILED: "failed",
  "FAILED FOR LACK OF A SECONDER": "failed",
  "FAILED FOR LACK OF SECONDER": "failed",
  "NOT CARRIED": "failed",
  TABLED: "tabled",
  WITHDRAWN: "withdrawn",
};

/**
 * Normalizes a raw motion result string to a display-friendly outcome.
 *
 * Case-insensitive, trims whitespace, returns null for unknown/missing values.
 */
export function normalizeMotionResult(
  result: string | null | undefined,
): MotionOutcome | null {
  if (result == null) return null;
  const normalized = result.trim().toUpperCase();
  if (normalized === "") return null;
  // Minutes can print punctuation or a numeric tally after the verdict.
  // Remove only those anchored suffixes, never accept an arbitrary prefix.
  const verdict = normalized.replace(/\.$/, "").replace(/\s+\(\d+\s*[-–—:]\s*\d+\)$/, "");
  return RESULT_MAP[verdict] ?? null;
}

/**
 * Tailwind class strings for each outcome category.
 * Used by MotionOutcomeBadge and anywhere badges appear.
 */
export const OUTCOME_STYLES: Record<MotionOutcome, string> = {
  passed: "bg-green-100 text-green-700 border-green-200",
  failed: "bg-red-100 text-red-700 border-red-200",
  tabled: "bg-yellow-100 text-yellow-700 border-yellow-200",
  withdrawn: "bg-zinc-100 text-zinc-600 border-zinc-200",
};

/**
 * Human-readable labels for each outcome category.
 */
export const OUTCOME_LABELS: Record<MotionOutcome, string> = {
  passed: "Passed",
  failed: "Failed",
  // Minutes say "table" for putting an item off; readers take "tabled" to mean presented (docs/writing-style.md).
  tabled: "Postponed",
  withdrawn: "Withdrawn",
};

// Only an extension of this meeting's hours, not an extension of a permit or
// a deadline, and not an extension combined with another action.
const MEETING_HOURS_PREFIX = /^(?:that )?(?:the )?(?:council|(?:[a-z]+ ){0,6}committee(?: of the whole)?) extend (?:the |this |its )(?:(?:regular|special|current) )?meeting /i;
const CLOCK_TIME = String.raw`(?:\d{1,2}(?::[0-5]\d)?\s*[ap]\.?m\.?|\d{1,2}:[0-5]\d|noon|midnight)`;
const END_OF_BUSINESS = "(?:end of (?:the )?(?:business|agenda)|business is concluded(?:, whichever is earlier)?)";
const UNTIL_TIME = new RegExp(String.raw`^(?:to|until) (?:${CLOCK_TIME}(?:[,:;]? or ${END_OF_BUSINESS})?|${END_OF_BUSINESS})[.!;]?$`, "i");
const BY_DURATION = /^by (?:\d+|one|two|three|four|five|ten|fifteen|twenty|thirty|forty-five|sixty|an) (?:minutes?|hours?)[.!;]?$/i;

export function isMeetingTimeExtension(motion: { text_content?: string | null }): boolean {
  const text = (motion.text_content || "").replace(/\s+/g, " ").trim();
  const prefix = text.match(MEETING_HOURS_PREFIX) ?? text.match(/^(?:motion to |that council at \d+:\d+ [ap]m,? )extend (?:the )?meeting /i);
  if (!prefix) return false;
  const duration = text.slice(prefix[0].length);
  return UNTIL_TIME.test(duration) || BY_DURATION.test(duration);
}

const ADJOURN_RE = /^\s*(that\s+)?(the\s+)?(council|meeting|committee)?\s*(be\s+)?adjourn/i;

/** Call to order, adopt agenda, adjourn…: folded away on meeting pages and left out of vote analysis. */
export function isProceduralMotion(
  motion: { disposition?: string | null; result?: string | null; text_content?: string | null },
  item?: { category?: string | null } | null,
): boolean {
  return (
    motion.disposition === "Procedural" ||
    (item?.category === "Procedural" && motion.disposition !== "Substantive") ||
    !motion.result ||
    ADJOURN_RE.test(motion.text_content || "")
  );
}

/** True when a motion's words were machine-read from scanned minutes, so a word may be wrong. */
export function isTranscribedMotion(motion: { meta?: any } | null | undefined): boolean {
  return motion?.meta?.text_source === "ocr_transcription_of_scanned_original";
}

export const TRANSCRIBED_NOTE = "Transcribed from scanned minutes";
export const TRANSCRIBED_TITLE = "Read by machine from a scanned page of the minutes, so a word may be wrong.";

/** The motions a page shows for one item: a motion folded into another under the same item is left out. That is the
 * original wording of a motion the minutes then amended (meta.amended_by, the "main motion as amended" replaces it)
 * or the same motion stored twice (meta.duplicate_of). Both stay in the record; the fold holds only while the motion
 * it points at is under the same item. */
export function withoutFoldedMotions<T extends { id?: number; meta?: any }>(motions: T[]): T[] {
  const ids = new Set(motions.map((m) => m.id));
  return motions.filter((m) => {
    const into = m.meta?.amended_by ?? m.meta?.duplicate_of;
    return !(into && into !== m.id && ids.has(into));
  });
}
