import { recordingRecap } from "./recording-recap";
import { recordDate } from "./page-meta";

type MeetingLike = { title: string; meeting_date: string; summary?: string | null; status?: string | null; has_agenda?: boolean | null; has_minutes?: boolean | null; has_transcript?: boolean | null; video_url?: string | null; meta?: any };

/** "(Bylaw 2299)", "(TUP26-0004)", "(Zoning Bylaw 2110)": codes stay out of running text. */
const CODE_PARENS = /\s*\((?=[^)]*\d)[^)]*\)/g;

/** A summary bullet as a sentence: no list marker, no codes, ends with a full stop. */
function sentence(bullet: string): string {
  const text = bullet.replace(/^\s*[-*•]\s*/, "").replace(CODE_PARENS, "").replace(/\s+/g, " ").trim().replace(/[;,:.\s]+$/, "");
  return text ? `${text}.` : "";
}

/**
 * The meeting's own words for search results and share cards: the meeting-highlights stage's
 * description when there is one, else the first points of the summary as sentences
 * ("May 19, 2026: Council approved …"), else a plain line about what the page has.
 */
export function meetingDescription(m: MeetingLike): string {
  const date = recordDate(m.meeting_date);
  const recap = recordingRecap(m.meta, m);
  if (recap) return `${date}: ${sentence(recap.entries[0].title)} Recap based on the City’s recording, awaiting official minutes.`;
  if (m.status === "Cancelled") return `${date}: Langford’s ${m.title} meeting was cancelled. See the City calendar and source notice.`;
  const highlight = m.meta?.highlights?.description;
  if (typeof highlight === "string" && highlight.trim()) return highlight.trim();
  const bullets = (m.summary || "").split(/\n+/).map(sentence).filter(Boolean);
  if (bullets.length) {
    // Bullets start with what happened ("Adopted …", "Recommended …"); name who did it.
    const subject = /council/i.test(m.title) ? "Council" : `The ${m.title}`;
    const [first, ...rest] = bullets;
    const lead = /^[A-Z][a-z]+ed\b/.test(first) ? `${subject} ${first[0].toLowerCase()}${first.slice(1)}` : first;
    const firstLine = `${date}: ${lead}`;
    const following = rest[0] && firstLine.length + rest[0].length + 1 <= 155 ? ` ${rest[0]}` : "";
    return firstLine + following;
  }
  const sources = [m.has_agenda && "agenda", m.has_minutes && "official minutes", m.video_url && "recording", m.has_transcript && "transcript"].filter(Boolean);
  return `${date}: Langford’s ${m.title} meeting. ${sources.length ? `Available records: ${sources.join(", ")}.` : "See the City’s calendar and available meeting records."}`;
}
