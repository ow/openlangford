import { Play } from "lucide-react";
import { contextTimestamp, recordingPointText, type RecordingContext } from "../../lib/recording-context";

export function RecordingDebate({ context, watch }: { context: RecordingContext; watch?: (seconds: number) => void }) {
  return (
    <section id={`recording-context-${context.itemId}`} aria-labelledby={`recording-heading-${context.itemId}`}
      className="mt-6 min-w-0 scroll-mt-24 border-t border-zinc-200 pt-5 sm:mt-8 sm:pt-6">
      <p className="mb-1 text-xs font-semibold text-brand-700">Decision in context</p>
      <h3 id={`recording-heading-${context.itemId}`} className="text-xl font-semibold leading-snug tracking-tight text-zinc-900">
        {context.title}
      </h3>
      {context.intro && <p className="mt-2 max-w-prose text-sm leading-relaxed text-zinc-700">{context.intro}</p>}

      <h4 className="mt-6 text-xs font-semibold tracking-wide text-zinc-600 uppercase">Inside the debate</h4>
      <ol className="mt-2 max-w-2xl list-none" role="list">
        {context.points.map((point) => {
          const timestamp = [Math.floor(point.seconds / 3600), Math.floor((point.seconds % 3600) / 60), point.seconds % 60]
            .map((value, i) => i ? String(value).padStart(2, "0") : String(value)).join(":");
          return (
            <li key={point.seconds} className="group relative min-w-0 pl-5 pb-4 last:pb-0">
              <span className="pointer-events-none absolute top-5 -bottom-5 left-1 w-px bg-brand-200 group-last:hidden" aria-hidden="true" />
              <span className="pointer-events-none absolute top-[18px] left-px size-[7px] rounded-full bg-brand-600" aria-hidden="true" />
              <div className="flex min-w-0 items-center justify-between gap-2">
                <h5 className="min-w-0 py-1 text-sm font-semibold leading-snug text-zinc-900">{point.title}</h5>
                <a href={contextTimestamp(context, point.seconds)}
                  onClick={watch ? (event) => {
                    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
                    event.preventDefault();
                    watch(point.seconds);
                  } : undefined}
                  aria-label={`Watch "${point.title}" at ${timestamp}`}
                  className="group/watch inline-flex min-h-11 shrink-0 items-center rounded-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-700">
                  <span className="inline-flex items-center gap-1.5 rounded-md bg-brand-50 px-2 py-1 text-xs font-semibold tabular-nums text-brand-700 group-hover/watch:bg-brand-100">
                    <Play className="size-3" aria-hidden="true" />{timestamp}
                  </span>
                </a>
              </div>
              <p className="-mt-0.5 max-w-prose text-sm leading-relaxed text-zinc-700">
                {recordingPointText(point).map((part, index) => part.href ? (
                  <a key={index} href={part.href}
                    className="font-medium text-brand-700 underline underline-offset-2 hover:text-brand-800">
                    {part.text}
                  </a>
                ) : part.text)}
              </p>
            </li>
          );
        })}
      </ol>

      {!!context.background?.length && (
        <div className="mt-6 border-t border-zinc-200 pt-4">
          <h4 className="text-xs font-semibold tracking-wide text-zinc-600 uppercase">Background and sources</h4>
          <ul className="mt-3 grid list-none gap-4">
            {context.background.map((note) => (
              <li key={note.title}>
                <h5 className="text-sm font-semibold text-zinc-900">{note.title}</h5>
                <p className="mt-1 max-w-prose text-sm leading-relaxed text-zinc-700">{note.text}</p>
                <ul className="mt-1 flex list-none flex-wrap gap-x-3 text-xs">
                  {note.sources.map((source) => (
                    <li key={source.href}>
                      <a href={source.href} className="inline-flex min-h-8 items-center font-medium text-brand-700 underline underline-offset-2">{source.label}</a>
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
