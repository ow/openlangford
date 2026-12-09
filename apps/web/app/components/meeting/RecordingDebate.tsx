import { contextTimestamp, type RecordingContext } from "../../lib/recording-context";

export function RecordingDebate({ context, watch }: { context: RecordingContext; watch?: (seconds: number) => void }) {
  return (
    <section id={`recording-context-${context.itemId}`} className="mt-5 scroll-mt-24 rounded-xl border border-zinc-200 bg-surface p-4 sm:p-5">
      <h3 className="font-semibold text-zinc-900">{context.title}</h3>
      <p className="mt-1 text-xs leading-relaxed text-zinc-600">From the City’s recording. These are the arguments made in debate, not additional decisions or conditions.</p>
      <ol className="mt-4 space-y-4">
        {context.points.map((point) => {
          const timestamp = [Math.floor(point.seconds / 3600), Math.floor((point.seconds % 3600) / 60), point.seconds % 60]
            .map((value, i) => i ? String(value).padStart(2, "0") : String(value)).join(":");
          return (
            <li key={point.seconds} className="border-l-2 border-zinc-200 pl-3">
              <h4 className="text-sm font-semibold text-zinc-900">{point.title}</h4>
              <p className="mt-0.5 text-sm leading-relaxed text-zinc-700">{point.text}</p>
              <a href={contextTimestamp(context, point.seconds)}
                onClick={watch ? (event) => {
                  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
                  event.preventDefault();
                  watch(point.seconds);
                } : undefined}
                aria-label={`Watch "${point.title}" at ${timestamp}`}
                className="mt-1 inline-block text-xs font-medium text-brand-700 underline underline-offset-2">
                Watch at {timestamp}
              </a>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
