import { ChevronDown, FileText, Play } from "lucide-react";
import { contextTimestamp, type RecordingContext } from "../../lib/recording-context";

export function RecordingDebate({ context, watch }: { context: RecordingContext; watch?: (seconds: number) => void }) {
  return (
    <section id={`recording-context-${context.itemId}`} aria-labelledby={`recording-heading-${context.itemId}`}
      className="mt-6 min-w-0 scroll-mt-24 border-t border-zinc-200 pt-5 sm:mt-8 sm:pt-6">
      <p className="mb-1 text-xs font-semibold text-brand-700">Decision in context</p>
      <h3 id={`recording-heading-${context.itemId}`} className="text-xl font-semibold leading-snug tracking-tight text-zinc-900">
        {context.title}
      </h3>
      {context.intro && <p className="mt-2 max-w-prose text-sm leading-relaxed text-zinc-700">{context.intro}</p>}

      <div className="mt-4 divide-y divide-zinc-200 border-y border-zinc-200">
        <details className="group">
          <summary className="flex min-h-12 cursor-pointer list-none items-center gap-2 py-2 text-sm font-semibold text-zinc-900 focus-visible:outline-2 focus-visible:outline-brand-700 [&::-webkit-details-marker]:hidden">
            <Play className="size-4 shrink-0 text-brand-700" aria-hidden="true" />
            <span className="flex-1">Watch the debate</span>
            <span className="text-xs font-normal tabular-nums text-zinc-600">{context.points.length} clips</span>
            <ChevronDown className="size-4 shrink-0 text-zinc-600 group-open:rotate-180" aria-hidden="true" />
          </summary>

          <ol className="divide-y divide-zinc-200 pb-2">
            {context.points.map((point) => {
              const timestamp = [Math.floor(point.seconds / 3600), Math.floor((point.seconds % 3600) / 60), point.seconds % 60]
                .map((value, i) => i ? String(value).padStart(2, "0") : String(value)).join(":");
              return (
                <li key={point.seconds} className="grid min-w-0 gap-x-4 py-3 sm:grid-cols-[minmax(0,1fr)_auto]">
                  <div>
                    <h4 className="text-sm font-semibold text-zinc-900">{point.title}</h4>
                    <p className="mt-1 max-w-prose text-sm leading-relaxed text-zinc-700">{point.text}</p>
                  </div>
                  <a href={contextTimestamp(context, point.seconds)}
                    onClick={watch ? (event) => {
                      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
                      event.preventDefault();
                      watch(point.seconds);
                    } : undefined}
                    aria-label={`Watch "${point.title}" at ${timestamp}`}
                    className="flex min-h-11 w-fit items-center gap-1.5 self-start text-xs font-medium tabular-nums text-brand-700 underline underline-offset-2">
                    <Play className="size-3" aria-hidden="true" />{timestamp}
                  </a>
                </li>
              );
            })}
          </ol>
        </details>
        {!!context.background?.length && (
          <details className="group">
            <summary className="flex min-h-12 cursor-pointer list-none items-center gap-2 py-2 text-sm font-semibold text-zinc-900 focus-visible:outline-2 focus-visible:outline-brand-700 [&::-webkit-details-marker]:hidden">
              <FileText className="size-4 shrink-0 text-brand-700" aria-hidden="true" />
              <span className="flex-1">Background and sources</span>
              <ChevronDown className="size-4 shrink-0 text-zinc-600 group-open:rotate-180" aria-hidden="true" />
            </summary>
            <ul className="divide-y divide-zinc-200 pb-2">
              {context.background.map((note) => (
                <li key={note.title} className="py-3">
                  <h4 className="text-sm font-semibold text-zinc-900">{note.title}</h4>
                  <p className="mt-1 max-w-prose text-sm leading-relaxed text-zinc-700">{note.text}</p>
                  <ul className="mt-1.5 flex flex-wrap gap-x-3 text-xs">
                    {note.sources.map((source) => (
                      <li key={source.href}>
                        <a href={source.href} className="inline-flex min-h-8 items-center font-medium text-brand-700 underline underline-offset-2">{source.label}</a>
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>
    </section>
  );
}
