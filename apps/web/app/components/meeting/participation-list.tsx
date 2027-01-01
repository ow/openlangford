import { useId, useState } from "react";
import { FileText } from "lucide-react";
import { Link } from "react-router";
import { participantPath } from "../../lib/people-paths";
import { cn } from "../../lib/utils";
import { writtenLetters, type WrittenParticipation } from "../../lib/written";

export type ParticipationSpeaker = {
  who: string;
  position: string;
  point: string;
  topic: string;
  /** Canonical people id stamped by the pipeline (unique full-name match, never council or staff). */
  person_id?: number | null;
  /** Hydrated by the loader when available, for the profile slug. */
  person?: { id: number; name?: string | null; slug?: string | null };
  /** Their role on that day, from the people page ("President, West Shore Developers Association"). */
  role?: string;
};
export type Participation = {
  overview?: string; source?: "minutes" | "transcript"; speakers?: ParticipationSpeaker[];
  /** Topic id -> positions of the speakers who spoke about it, judged by the pipeline (participation_mentions). */
  about_matters?: Record<string, number[]>;
};

export const POSITION_LABEL: Record<string, string> = {
  supports: "Supports",
  opposes: "Opposes",
  concerned: "Concerned",
  asks: "Asks",
  mixed: "Mixed",
};

export const POSITION_TONE: Record<string, string> = {
  supports: "text-emerald-700",
  opposes: "text-red-700",
  concerned: "text-amber-700",
};

const STOP = new Set(["the", "and", "for", "with", "from", "bylaw", "city", "langford", "plan", "road", "avenue"]);
const words = (t: string) =>
  new Set(t.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !STOP.has(w)));

/** Speakers relevant to a matter: those the pipeline judged to be about it (or one of the topics merged into it);
 * not yet judged, by overlap between their topic and the matter's title/summary. */
export function speakersAbout(p: Participation | undefined, about: string, matterIds: number[] = []): ParticipationSpeaker[] {
  const speakers = p?.speakers || [];
  const judged = matterIds.map((id) => p?.about_matters?.[String(id)]).filter((v): v is number[] => Array.isArray(v));
  if (judged.length) {
    const keep = new Set(judged.flat());
    return speakers.filter((_, i) => keep.has(i));
  }
  const target = words(about);
  return speakers.filter((s) => [...words(`${s.topic} ${s.point}`)].some((w) => target.has(w)));
}

type SubmissionSource = { href: string; count: number };

/** Public comment, one line per speaker (from the meeting transcript). */
export function ParticipationList({
  participation,
  speakers,
  note,
  sourceForSpeaker,
  id,
  className,
}: {
  participation?: Participation;
  speakers?: ParticipationSpeaker[];
  /** Short aside per person, e.g. "also wrote in". */
  note?: (who: string) => string | null;
  sourceForSpeaker?: (index: number) => SubmissionSource | undefined;
  id?: string;
  className?: string;
}) {
  const list = speakers ?? participation?.speakers ?? [];
  if (!list.length) return null;
  return (
    <ul id={id} className={cn("space-y-2", className)}>
      {list.map((s, i) => {
        const source = sourceForSpeaker?.(i);
        const sourceLabel = source
          ? `Original source document for ${s.who}${source.count > 1 ? ` (${source.count} submissions in this document)` : ""}`
          : undefined;
        return (
          <li key={i} className="text-sm leading-relaxed text-zinc-700">
            {/* Only the pipeline's person_id links a speaker; the name string never does. */}
            {s.person_id ? (
              <Link
                to={participantPath(s.person?.id === s.person_id ? s.person : { id: s.person_id })}
                className="font-medium text-zinc-900 underline decoration-zinc-300 underline-offset-2 hover:text-brand-700 hover:decoration-brand-300"
              >
                {s.who}
              </Link>
            ) : (
              <span className="font-medium text-zinc-900">{s.who}</span>
            )}
            {source && (
              <Link
                to={source.href}
                aria-label={sourceLabel}
                title={sourceLabel}
                className="inline-block px-1.5 py-1 -my-1 align-middle leading-none text-zinc-500 hover:text-brand-700"
              >
                <FileText aria-hidden="true" className="size-3.5" />
              </Link>
            )}
            {s.role && <span className="text-zinc-500"> · {s.role}</span>}
            {POSITION_LABEL[s.position] && (
              <span className={cn("ml-1.5 text-xs font-medium", POSITION_TONE[s.position] || "text-zinc-500")}>
                {POSITION_LABEL[s.position]}
              </span>
            )}
            <span className="text-zinc-400"> · {s.topic}</span>
            {note?.(s.who) && <span className="text-zinc-400"> · {note(s.who)}</span>}
            <br />
            {s.point}
          </li>
        );
      })}
    </ul>
  );
}

const TALLY_LABEL: Record<string, string> = {
  opposes: "opposed",
  supports: "in support",
  concerned: "concerned",
  mixed: "mixed",
  asks: "questions",
  other: "other",
};

/** "8 opposed · 3 mixed · 1 in support", largest first. */
export function positionTally(list: { position: string }[]) {
  const counts = new Map<string, number>();
  for (const { position } of list) counts.set(position, (counts.get(position) || 0) + 1);
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([position, n]) => `${n} ${TALLY_LABEL[position] ?? position}`)
    .join(" · ");
}

/** Letters and emails residents sent in, from the agenda package. */
export function WrittenSubmissions({
  written,
  documentHref,
  note,
  limit = 4,
  className,
}: {
  written?: WrittenParticipation;
  documentHref?: (documentId: number) => string;
  note?: (who: string) => string | null;
  limit?: number;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const letters = writtenLetters(written);
  if (!letters.length) return null;
  const shown = open ? letters : letters.slice(0, limit);
  // The extracted document may contain several letters; keep its link on
  // each corresponding summary, not in a second list of numbered links.
  const sources = written?.documents?.flatMap((document) =>
    (document.letters || []).map(() => documentHref && document.extracted_document_id
      ? { href: documentHref(document.extracted_document_id), count: document.letters.length }
      : undefined),
  ) ?? [];
  const remaining = letters.length - limit;
  return (
    <div className={cn("space-y-2", className)}>
      <p className="text-xs tabular-nums text-zinc-500">{positionTally(letters)}</p>
      <ParticipationList id={listId} speakers={shown as ParticipationSpeaker[]} note={note} sourceForSpeaker={(index) => sources[index]} />
      {remaining > 0 && (
        <button
          type="button"
          onClick={() => setOpen(!open)}
          aria-expanded={open}
          aria-controls={listId}
          className="text-xs font-medium text-brand-700 hover:underline"
        >
          {open ? "Show fewer letters" : `Show ${remaining} more ${remaining === 1 ? "letter" : "letters"}`}
        </button>
      )}
    </div>
  );
}
