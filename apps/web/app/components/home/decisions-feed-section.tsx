import { useState } from "react";
import { meetingPath } from "../../lib/paths";
import { Link } from "react-router";
import { Scale } from "lucide-react";
import { Badge } from "../ui/badge";
import { cn, formatDate } from "../../lib/utils";
import { MotionOutcomeBadge } from "../motion-outcome-badge";
import { SectionHeading } from "../ui/section-heading";
import { displayTitle } from "../../lib/display-text";

interface Decision {
  id: number;
  summary: string;
  /** False while `summary` is still the minutes' own wording. */
  plainLanguage?: boolean;
  headline?: string | null;
  /** The agenda item the motion was made under. */
  subject?: string | null;
  result: string;
  financialCost: number | null;
  meetingId: number;
  meetingSlug?: string | null;
  meetingDate: string;
  meetingTitle: string;
  yesCount: number;
  noCount: number;
  voteCoverage?: string | null;
  isDivided: boolean;
}

interface DecisionsFeedSectionProps {
  decisions: Decision[];
}

/** What a row leads with, and the sentence under it. Minutes wording never leads when something plainer exists. */
function decisionCopy(d: Decision): { title: string; headline: boolean; body: string | null } {
  const plain = d.plainLanguage !== false;
  if (d.headline) return { title: d.headline, headline: true, body: plain ? d.summary : null };
  if (plain || !d.subject) return { title: d.summary, headline: false, body: null };
  return { title: displayTitle(d.subject), headline: true, body: d.summary };
}

export function DecisionsFeedSection({ decisions }: DecisionsFeedSectionProps) {
  if (decisions.length === 0) return null;

  const [filter, setFilter] = useState<"recent" | "divided">("recent");

  const dividedDecisions = decisions.filter((d) => d.isDivided);
  const displayedDecisions =
    filter === "divided" ? dividedDecisions : decisions.slice(0, 10);
  // One heading per meeting, instead of its date and name under every decision.
  const meetings: Decision[][] = [];
  for (const decision of displayedDecisions) {
    const last = meetings[meetings.length - 1];
    if (last?.[0].meetingId === decision.meetingId) last.push(decision);
    else meetings.push([decision]);
  }

  return (
    <section>
      <SectionHeading
        title="Recent decisions"
        icon={Scale}
        action={
          <div className="flex gap-1 bg-zinc-100 rounded-lg p-1">
            <button
              onClick={() => setFilter("recent")}
              className={cn(
                "px-3 py-1 rounded-md text-xs font-semibold transition-colors",
                filter === "recent"
                  ? "bg-surface text-zinc-900 shadow-sm"
                  : "text-zinc-500 hover:text-zinc-700"
              )}
            >
              All
            </button>
            <button
              onClick={() => setFilter("divided")}
              className={cn(
                "px-3 py-1 rounded-md text-xs font-semibold transition-colors",
                filter === "divided"
                  ? "bg-surface text-zinc-900 shadow-sm"
                  : "text-zinc-500 hover:text-zinc-700"
              )}
            >
              Dissent
              {dividedDecisions.length > 0 && (
                <span className="ml-1.5 inline-flex items-center justify-center min-w-4 h-4 px-1 rounded-full bg-amber-100 text-amber-800 text-[10px] font-bold">
                  {dividedDecisions.length}
                </span>
              )}
            </button>
          </div>
        }
      />

      {displayedDecisions.length === 0 ? (
        <div className="bg-surface rounded-2xl border border-zinc-200 shadow-sm p-6 text-center">
          <p className="text-sm text-zinc-500">
            No recorded dissent in these recent decisions
          </p>
        </div>
      ) : (
        <div className="bg-surface rounded-2xl border border-zinc-200 shadow-sm overflow-hidden divide-y divide-zinc-100">
          {meetings.map((group) => (
            <div key={group[0].meetingId}>
              <h3 className="border-b border-zinc-100 bg-zinc-50 px-4 py-2 text-xs font-semibold text-zinc-600">
                {formatDate(group[0].meetingDate)}
                {group[0].meetingTitle && ` · ${group[0].meetingTitle}`}
              </h3>
              <ul className="divide-y divide-zinc-100">
                {group.map((decision) => {
                  const copy = decisionCopy(decision);
                  return (
                    <li key={decision.id}>
                      <Link
                        to={meetingPath({ id: decision.meetingId, slug: decision.meetingSlug })}
                        className="block px-4 py-3.5 hover:bg-zinc-50 transition-colors"
                      >
                        <p className={cn("text-[15px] leading-snug", copy.headline ? "font-semibold text-zinc-900" : "font-medium text-zinc-800")}>
                          {copy.title}
                        </p>
                        {copy.body && (
                          <p className="mt-1 text-sm leading-snug text-zinc-600 line-clamp-2">{copy.body}</p>
                        )}

                        <div className="mt-2 flex flex-wrap items-center gap-2">
                          {/* Result badge */}
                          <MotionOutcomeBadge result={decision.result} className="text-[10px] border-0" />

                          {/* Vote tally — only when individual votes were recorded */}
                          {/* Complete (reconstructed) roll calls show the tally; partial
                              records usually name only the people opposed. */}
                          {decision.voteCoverage === "reconstructed_complete" &&
                          decision.yesCount + decision.noCount > 0 ? (
                            <span
                              className="inline-flex items-center gap-1.5 text-xs font-medium text-zinc-500"
                              title="Reconstructed from official minutes and attendance"
                            >
                              {decision.yesCount}–{decision.noCount}
                              <span className="flex items-center gap-0.5" aria-hidden="true">
                                {Array.from({ length: decision.yesCount }).map((_, i) => (
                                  <span key={`y-${i}`} className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                                ))}
                                {Array.from({ length: decision.noCount }).map((_, i) => (
                                  <span key={`n-${i}`} className="w-1.5 h-1.5 rounded-full bg-red-500" />
                                ))}
                              </span>
                            </span>
                          ) : decision.noCount > 0 ? (
                            <Badge variant="warning" className="text-[10px]">
                              {decision.noCount} recorded opposed
                            </Badge>
                          ) : null}

                          {/* Financial cost */}
                          {decision.financialCost != null &&
                            decision.financialCost > 0 && (
                              <Badge variant="muted" className="text-[10px] tabular-nums">
                                ${decision.financialCost.toLocaleString()}
                              </Badge>
                            )}
                        </div>

                      </Link>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
