/**
 * What the home page hero leads with. Two things compete for the big type: what Council did lately
 * and what is on the next agenda. The agenda leads once one is posted, unless a meeting has only
 * just happened; otherwise the latest news leads and the coming meetings sit in a side panel.
 */
import { summaryPoints } from "../components/meeting/MeetingSummary";
import { highlightPoints, pointHeadlines } from "./meeting-summary";
import { normalizeMotionResult, OUTCOME_LABELS } from "./motion-utils";
import { meetingPath } from "./paths";
import { recordingOutcomeAnchor, type RecordingOutcome } from "./recording-recap";
import { formatDate } from "./utils";

export interface HeroDecision {
  id: number;
  summary: string;
  headline?: string | null;
  result: string;
  meetingId: number;
  meetingSlug?: string | null;
  meetingDate: string;
  meetingTitle: string;
  yesCount: number;
  noCount: number;
  voteCoverage?: string | null;
  isDivided: boolean;
}

export interface HeroEvent {
  id: number;
  slug?: string | null;
  title: string;
  meeting_date: string;
  /** "17:30", from the City's calendar. */
  start_time?: string | null;
  has_agenda?: boolean | null;
  /** A planned meeting's summary is what its agenda proposes, as Markdown bullets. */
  summary?: string | null;
  headlines?: unknown;
}

export interface HeroMeeting {
  id: number;
  slug?: string | null;
  title: string;
  meeting_date: string;
  summary?: string | null;
  highlights?: unknown;
  recordingOutcomes?: RecordingOutcome[] | null;
  headlines?: unknown;
}

/** A summary point: its short headline when the pipeline has written one, else its first sentence. */
export interface HeroPoint {
  text: string;
  /** True when `text` is a headline, short enough for the largest type. */
  short: boolean;
  /** The sentence behind a headline. */
  deck?: string;
  itemId?: number;
}

export interface HeroStory extends HeroPoint {
  key: string;
  href: string;
  /** "Passed 5–0" */
  detail?: string;
  dissent?: boolean;
  /** "October 5, 2026 · Regular Council" */
  meta?: string;
}

export interface HeroUpcoming extends HeroEvent {
  href: string;
  /** "Tonight · 5:30 pm", "Tuesday · 5:30 pm" */
  when: string;
  /** "Dec 8 · 5:30 pm", for beside a heading that already names the day. */
  dateAndTime: string;
  isToday: boolean;
  inDays: number;
  /** Up to three things the agenda proposes; empty until an agenda is posted. */
  points: HeroPoint[];
}

export interface HeroState {
  lately: {
    kind: "decisions" | "meeting" | "none";
    label: string;
    awaitingMinutes?: boolean;
    stories: HeroStory[];
    more: { label: string; href: string } | null;
  };
  upcoming: HeroUpcoming[];
  /** The first coming meeting with a posted agenda. */
  featured: HeroUpcoming | null;
  agendaLeads: boolean;
  agendaHeading: string | null;
}

const ABBREVIATION = /(?:\b(?:Mr|Mrs|Ms|Dr|St|Mt|No|Ave|Rd|Blvd|vs|Inc|Ltd)|[ap]\.m)\.$/i;

/** The first sentence of a summary point, for large type. */
export function firstSentence(text: string): string {
  const boundary = /[.!?](?=\s+["“]?[A-Z])/g;
  let match: RegExpExecArray | null;
  while ((match = boundary.exec(text)) !== null) {
    const sentence = text.slice(0, match.index + 1);
    if (!ABBREVIATION.test(sentence)) return sentence;
  }
  return text;
}

/** Whole days from one YYYY-MM-DD date to another. */
export function daysBetween(from: string, to: string): number {
  const utc = (d: string) => {
    const [y, m, day] = d.split("-").map(Number);
    return Date.UTC(y, m - 1, day);
  };
  return Math.round((utc(to) - utc(from)) / 86_400_000);
}

/** "17:30" → "5:30 pm" */
export function formatStartTime(time?: string | null): string | null {
  const match = time?.match(/^(\d{1,2}):(\d{2})/);
  if (!match) return null;
  const hour = Number(match[1]);
  return `${hour % 12 || 12}:${match[2]} ${hour < 12 ? "am" : "pm"}`;
}

function dayWord(inDays: number, date: string, startTime?: string | null): string {
  if (inDays === 0) return Number(startTime?.split(":")[0]) >= 17 ? "Tonight" : "Today";
  if (inDays === 1) return "Tomorrow";
  return formatDate(date, { weekday: "long" });
}

function voteLabel(d: HeroDecision): string {
  const outcome = normalizeMotionResult(d.result);
  // An outcome outside the usual four ("NO SECONDER") reads as a sentence, as its badge does elsewhere.
  const label = outcome ? OUTCOME_LABELS[outcome] : d.result.trim().charAt(0).toUpperCase() + d.result.trim().slice(1).toLowerCase();
  if (d.voteCoverage === "reconstructed_complete" && d.yesCount + d.noCount > 0) {
    return `${label} ${d.yesCount}–${d.noCount}`;
  }
  return label;
}

function meetingPoints(meeting: HeroMeeting | HeroEvent | null | undefined): HeroPoint[] {
  if (!meeting) return [];
  const points = highlightPoints(meeting) ?? (meeting.summary
    ? summaryPoints(meeting.summary).map((text) => ({ text, links: [] })) : []);
  const headlines = pointHeadlines(meeting);
  return points.slice(0, 3).map(({ text, links }) => {
    const headline = headlines.get(text.trim());
    const itemId = links[0]?.agenda_item_id;
    return headline ? { text: headline, short: true, deck: text, itemId } : { text: firstSentence(text), short: false, itemId };
  });
}

export function heroState({ today, decisions, latestMeeting, upcoming }: {
  today: string;
  decisions: HeroDecision[];
  latestMeeting?: HeroMeeting | null;
  upcoming: HeroEvent[];
}): HeroState {
  // Decisions only exist once a meeting's minutes are in. A newer meeting known from its recording
  // alone leads with its summary instead of older decisions.
  const recorded = latestMeeting?.recordingOutcomes ?? [];
  const latestPoints = meetingPoints(latestMeeting);
  const newestDecisionDate = decisions[0]?.meetingDate ?? "";
  let lately: HeroState["lately"];
  let latelyDate: string | null = null;
  if (latestMeeting && (recorded.length > 0 || latestPoints.length > 0) && latestMeeting.meeting_date >= newestDecisionDate) {
    const href = meetingPath(latestMeeting);
    latelyDate = latestMeeting.meeting_date;
    lately = {
      kind: "meeting",
      label: `From the ${formatDate(latestMeeting.meeting_date, { month: "long", day: "numeric" })} meeting`,
      awaitingMinutes: recorded.length > 0,
      stories: recorded.length ? recorded.slice(0, 3).map((outcome) => ({
        text: outcome.title, short: true, deck: firstSentence(outcome.text),
        key: `recording-${outcome.itemId}`, href: `${href}#${recordingOutcomeAnchor(outcome.itemId)}`,
      })) : latestPoints.map((point, i) => ({ ...point, key: `point-${i}`,
        href: point.itemId ? `${href}#item-${point.itemId}` : href,
      })),
      more: { label: "Read what happened", href },
    };
  } else if (decisions.length > 0) {
    latelyDate = newestDecisionDate;
    lately = {
      kind: "decisions",
      label: "What council decided lately",
      stories: decisions.slice(0, 3).map((d) => ({
        key: `decision-${d.id}`,
        text: d.headline || d.summary,
        short: !!d.headline,
        href: meetingPath({ id: d.meetingId, slug: d.meetingSlug }),
        detail: voteLabel(d),
        dissent: d.isDivided,
        meta: `${formatDate(d.meetingDate)} · ${d.meetingTitle}`,
      })),
      more: null,
    };
  } else {
    lately = { kind: "none", label: "", stories: [], more: null };
  }

  const coming: HeroUpcoming[] = upcoming.slice(0, 3).map((m) => {
    const inDays = daysBetween(today, m.meeting_date);
    const time = formatStartTime(m.start_time);
    return {
      ...m,
      href: meetingPath(m),
      inDays,
      isToday: inDays === 0,
      when: [dayWord(inDays, m.meeting_date, m.start_time), time].filter(Boolean).join(" · "),
      dateAndTime: [formatDate(m.meeting_date, { month: "short", day: "numeric" }), time].filter(Boolean).join(" · "),
      points: m.has_agenda ? meetingPoints(m) : [],
    };
  });

  const featured = coming.find((m) => m.points.length > 0) ?? null;
  // One point is usually a closed session: not worth the big type.
  const justMet = latelyDate != null && daysBetween(latelyDate, today) <= 2;
  // Keep the latest outcomes prominent; promote an agenda mainly when it is imminent.
  const agendaLeads = !!featured && featured.points.length >= 2 &&
    (lately.kind === "none" || featured.inDays <= 1 || (!justMet && featured.inDays <= 3));

  let agendaHeading: string | null = null;
  if (featured) {
    if (featured.inDays <= 1) agendaHeading = `On the agenda ${dayWord(featured.inDays, featured.meeting_date, featured.start_time).toLowerCase()}`;
    else if (featured.inDays < 7) agendaHeading = `On the agenda for ${formatDate(featured.meeting_date, { weekday: "long" })}`;
    else agendaHeading = `On the agenda for ${formatDate(featured.meeting_date, { month: "long", day: "numeric" })}`;
  }

  return { lately, upcoming: coming, featured, agendaLeads, agendaHeading };
}
