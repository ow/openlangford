import { ChevronRight } from "lucide-react";
import { Link } from "react-router";
import { DEFAULT_MUNICIPALITY } from "../../lib/site-config";
import { cn, formatDate } from "../../lib/utils";
import {
  heroState,
  type HeroDecision,
  type HeroEvent,
  type HeroMeeting,
  type HeroState,
  type HeroStory,
  type HeroUpcoming,
} from "../../lib/home-hero";

export type { HeroDecision, HeroEvent } from "../../lib/home-hero";

interface HomeHeroProps {
  shortName: string;
  /** Today in Langford, YYYY-MM-DD, from the loader so server and browser agree. */
  today: string;
  decisions: HeroDecision[];
  latestMeeting?: HeroMeeting | null;
  upcoming: HeroEvent[];
  /** Where a visitor signs up for email alerts; null hides the prompt. */
  alertsHref?: string | null;
}

const eyebrow = "text-xs font-semibold uppercase tracking-wider";

const DATE_TONES = {
  strong: "bg-brand-600 text-white",
  soft: "bg-brand-50 text-brand-800",
  /** On the dark panel. */
  dark: "bg-surface/10 text-white",
};

function DateBlock({ date, tone }: { date: string; tone: keyof typeof DATE_TONES }) {
  return (
    <span className={cn("flex w-14 shrink-0 flex-col items-center rounded-xl py-2", DATE_TONES[tone])}>
      <span className="text-[11px] font-bold uppercase tracking-wide">{formatDate(date, { month: "short" })}</span>
      <span className="text-2xl font-extrabold leading-none tabular-nums">{formatDate(date, { day: "numeric" })}</span>
    </span>
  );
}

function StoryMeta({ story }: { story: HeroStory }) {
  if (!story.detail && !story.meta) return null;
  return (
    <span className="mt-3 block">
      {story.detail && (
        <span className="block text-sm text-brand-100">
          {story.detail}
          {story.dissent && (
            <span className="ml-2 rounded-full bg-amber-300 px-2 py-0.5 text-xs font-semibold text-amber-950">Dissent</span>
          )}
        </span>
      )}
      {story.meta && <span className="mt-1 block text-xs text-brand-200">{story.meta}</span>}
    </span>
  );
}

function AwaitingMinutes() {
  return <span className="rounded-full border border-surface/35 px-2.5 py-1 text-xs font-medium text-brand-100">Awaiting official minutes</span>;
}

/** The latest news in the big type: one lead story, two beneath it. */
function LatelyLead({ lately, shortName }: { lately: HeroState["lately"]; shortName: string }) {
  if (lately.stories.length === 0) {
    return (
      <p className="mt-4 max-w-2xl text-3xl font-extrabold leading-[1.05] tracking-tight md:text-5xl">
        {shortName} council meetings and decisions in plain language
      </p>
    );
  }
  const [lead, ...rest] = lately.stories;
  return (
    <section>
      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-2">
        <h2 className="text-sm font-medium text-brand-200">{lately.label}</h2>
        {lately.awaitingMinutes && <AwaitingMinutes />}
      </div>
      <Link to={lead.href} className="group mt-6 block">
        <span className="block text-sm font-bold tabular-nums text-brand-300">01</span>
        <span
          className={cn(
            "mt-2 block decoration-2 underline-offset-4 group-hover:underline",
            // Only a real headline gets the display size; a sentence stays at reading size.
            lead.short ? "text-4xl font-extrabold leading-[1.05] tracking-tight md:text-6xl" : "max-w-2xl text-xl font-semibold leading-snug md:text-2xl",
          )}
        >
          {lead.text}
        </span>
        {lead.deck && <span className="mt-4 block max-w-xl text-base leading-snug text-brand-100">{lead.deck}</span>}
        <StoryMeta story={lead} />
      </Link>
      {rest.length > 0 && (
        <ol start={2} className="mt-8 grid gap-6 sm:grid-cols-2 md:mt-10 md:gap-8">
          {rest.map((story, i) => (
            <li key={story.key} className="border-t border-surface/25 pt-4">
              <Link to={story.href} className="group block">
                <span className="block text-sm font-bold tabular-nums text-brand-300">0{i + 2}</span>
                <span
                  className={cn(
                    "mt-2 block decoration-2 underline-offset-4 group-hover:underline",
                    story.short ? "text-xl font-extrabold leading-tight tracking-tight md:text-2xl" : "text-base font-medium leading-snug",
                  )}
                >
                  {story.text}
                </span>
                {story.deck && <span className="mt-2 block text-sm leading-snug text-brand-100">{story.deck}</span>}
                <StoryMeta story={story} />
              </Link>
            </li>
          ))}
        </ol>
      )}
      {lately.more && (
        <Link
          to={lately.more.href}
          className="mt-8 inline-flex min-h-12 items-center rounded-xl bg-surface px-5 text-sm font-bold text-brand-900 hover:bg-brand-50"
        >
          {lately.more.label}
        </Link>
      )}
    </section>
  );
}

/** The coming meetings, with what the next posted agenda proposes. */
function UpNextPanel({ state, alertsHref }: { state: HeroState; alertsHref?: string | null }) {
  const { upcoming, featured } = state;
  return (
    <aside className="rounded-2xl bg-surface p-5 text-zinc-900 shadow-xl ring-1 ring-black/5 md:p-6">
      <div className="flex items-center justify-between gap-3">
        <h2 className={cn(eyebrow, "text-brand-700")}>Up next</h2>
        <Link to="/meetings" className="-my-3 -mr-1 inline-flex min-h-11 items-center gap-0.5 text-sm font-bold text-brand-700 hover:text-brand-800">
          Full calendar
          <ChevronRight className="h-4 w-4" aria-hidden="true" />
        </Link>
      </div>
      {upcoming.length === 0 ? (
        <p className="mt-3 text-sm text-zinc-600">No upcoming meeting listings yet.</p>
      ) : (
        <ol className="mt-3 space-y-3">
          {upcoming.map((m, i) => (
            <li key={m.id}>
              <Link to={m.href} className="group flex items-center gap-4">
                <DateBlock date={m.meeting_date} tone={i === 0 ? "strong" : "soft"} />
                <span className="min-w-0">
                  <span className={cn("block text-xs font-bold", m.isToday ? "text-amber-800" : "text-zinc-600")}>{m.when}</span>
                  <span className="mt-0.5 block text-lg font-extrabold leading-snug tracking-tight group-hover:text-brand-700">
                    {m.title}
                  </span>
                  {m.points.length === 0 && (
                    <span className="block text-xs text-zinc-600">
                      {m.has_agenda ? "Agenda posted" : "Agenda not yet published"}
                    </span>
                  )}
                </span>
              </Link>
              {m === featured && (
                <div className="mt-3">
                  <p className={cn(eyebrow, "text-zinc-600")}>On the agenda</p>
                  <ul className="mt-1 divide-y divide-zinc-200 border-t border-zinc-200">
                    {m.points.map((point) => (
                      <li key={point.text} className="py-2.5 text-[15px] font-semibold leading-snug text-zinc-800">
                        {point.text}
                      </li>
                    ))}
                  </ul>
                  <Link
                    to={m.href}
                    className="mt-1 flex min-h-11 items-center justify-center rounded-xl bg-brand-700 px-4 text-sm font-bold text-white hover:bg-brand-800"
                  >
                    Read the agenda
                  </Link>
                </div>
              )}
            </li>
          ))}
        </ol>
      )}
      {!featured && alertsHref && upcoming.length > 0 && (
        <Link
          to={alertsHref}
          className="mt-4 flex min-h-11 items-center justify-center rounded-xl bg-brand-700 px-4 text-sm font-bold text-white hover:bg-brand-800"
        >
          Get agenda alerts by email
        </Link>
      )}
      {upcoming.length === 0 && (
        <a href={DEFAULT_MUNICIPALITY.meetingPortalUrl} className="mt-1 inline-flex min-h-11 items-center text-sm font-medium text-brand-700 underline underline-offset-4">
          City meeting portal
        </a>
      )}
    </aside>
  );
}

/** A posted agenda in the big type. */
function AgendaLead({ meeting, heading, alertsHref }: { meeting: HeroUpcoming; heading: string; alertsHref?: string | null }) {
  return (
    <section>
      <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2">
        {/* The heading names the day ("tonight", "for Tuesday"), so the badge gives the date and time. */}
        <span className="rounded-full bg-amber-300 px-3 py-1 text-xs font-bold text-amber-950">{meeting.dateAndTime}</span>
        <span className="text-sm font-semibold text-brand-100">{meeting.title}</span>
      </div>
      <h2 className="mt-4 text-3xl font-extrabold leading-[1.05] tracking-tight md:text-5xl">{heading}</h2>
      <ol className="mt-8">
        {meeting.points.map((point, i) => (
          <li key={point.text} className="flex gap-4 border-t border-surface/25 py-4 md:gap-5 md:py-5">
            <span className="pt-1 text-sm font-bold tabular-nums text-brand-300">0{i + 1}</span>
            <div>
              <p className={point.short ? "text-2xl font-extrabold leading-tight tracking-tight md:text-3xl" : "text-base font-medium leading-snug md:text-lg"}>
                {point.text}
              </p>
              {point.deck && <p className="mt-1.5 text-[15px] leading-snug text-brand-100">{point.deck}</p>}
            </div>
          </li>
        ))}
      </ol>
      <div className="mt-2 flex flex-wrap gap-3">
        <Link
          to={meeting.href}
          className="inline-flex min-h-12 items-center rounded-xl bg-surface px-5 text-sm font-bold text-brand-900 hover:bg-brand-50"
        >
          Read the agenda
        </Link>
        {alertsHref && (
          <Link
            to={alertsHref}
            className="inline-flex min-h-12 items-center rounded-xl border border-surface/50 px-5 text-sm font-semibold text-white hover:bg-surface/10"
          >
            Get agenda alerts by email
          </Link>
        )}
      </div>
    </section>
  );
}

/** Beside a leading agenda: the latest news, then the calendar. Each section has a heading row with its link. */
function LatelyPanel({ state }: { state: HeroState }) {
  const { lately, upcoming, featured } = state;
  const heading = "text-sm font-bold text-white";
  const more = "shrink-0 text-xs font-semibold text-brand-200 underline decoration-brand-400 underline-offset-4 hover:text-white";
  return (
    <aside className="rounded-2xl bg-brand-900 p-5 md:p-6">
      {lately.stories.length > 0 && (
        <section className="mb-6">
          <div className="flex items-baseline justify-between gap-3">
            <h2 className={heading}>{lately.kind === "meeting" ? lately.label.replace(/^From the /, "Last meeting · ").replace(/ meeting$/, "") : "Decided lately"}</h2>
            <Link to={lately.more?.href ?? "/meetings"} className={more}>
              {lately.more ? "What happened" : "All meetings"}
            </Link>
          </div>
          {lately.awaitingMinutes && <div className="mt-2"><AwaitingMinutes /></div>}
          <ul className="mt-2 divide-y divide-surface/15 border-t border-surface/15">
            {lately.stories.map((story) => (
              <li key={story.key}>
                <Link to={story.href} className="group block py-2.5">
                  <span className="block text-[15px] font-medium leading-snug text-brand-50 group-hover:underline">{story.text}</span>
                  {(story.detail || story.meta) && (
                    <span className="mt-0.5 block text-xs text-brand-200">
                      {[story.detail, story.meta].filter(Boolean).join(" · ")}
                    </span>
                  )}
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}
      <section>
        <div className="flex items-baseline justify-between gap-3">
          <h2 className={heading}>Coming up</h2>
          <Link to="/meetings" className={more}>
            Full calendar
          </Link>
        </div>
        {/* The leading meeting is listed too, so the dates read as one calendar. */}
        <ul className="mt-3 space-y-3">
          {upcoming.map((m) => (
            <li key={m.id}>
              <Link to={m.href} className="group flex items-center gap-3.5">
                <DateBlock date={m.meeting_date} tone="dark" />
                <span className="min-w-0">
                  <span className="block font-bold leading-snug group-hover:underline">{m.title}</span>
                  <span className="block text-xs text-brand-200">
                    {m.when}
                    {m === featured ? " · Agenda posted" : m.has_agenda ? "" : " · Agenda not yet published"}
                  </span>
                </span>
              </Link>
            </li>
          ))}
        </ul>
        {upcoming.length === 1 && (
          <p className="mt-3 text-xs text-brand-200">No other upcoming meeting listings yet.</p>
        )}
      </section>
    </aside>
  );
}

export function HomeHero({ shortName, today, decisions, latestMeeting, upcoming, alertsHref }: HomeHeroProps) {
  const state = heroState({ today, decisions, latestMeeting, upcoming });
  const agendaLeads = state.agendaLeads && state.featured && state.agendaHeading;
  return (
    <div className="light-scope relative overflow-hidden bg-gradient-to-b from-brand-600 to-brand-800 text-white">
      <div className="container mx-auto max-w-6xl px-4 pt-10 pb-12 md:pt-14 md:pb-16">
        <div className="grid gap-10 lg:grid-cols-[minmax(0,1fr)_23rem] lg:items-start lg:gap-14">
          {/* The page title heads the lead column, with the lead's own dateline directly under it. */}
          <div>
            <h1 className="text-xl font-extrabold tracking-tight text-white md:text-2xl">What's happening in {shortName}</h1>
            {agendaLeads
              ? <AgendaLead meeting={state.featured!} heading={state.agendaHeading!} alertsHref={alertsHref} />
              : <LatelyLead lately={state.lately} shortName={shortName} />}
          </div>
          {agendaLeads ? <LatelyPanel state={state} /> : <UpNextPanel state={state} alertsHref={alertsHref} />}
        </div>
      </div>
    </div>
  );
}
