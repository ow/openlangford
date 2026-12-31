import { AsyncLocalStorage } from "node:async_hooks";

interface ReviewEvent { stage: string; ms: number; detail: unknown }
export interface ReviewTrace {
  version: 1;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  durationMs: number;
  events: ReviewEvent[];
}
const runs = new AsyncLocalStorage<{ start: number; trace: ReviewTrace }>();

// Keep evidence references and decisions, not a second corpus of documents, credentials,
// emails, model prompts, chain of thought, staff notes or raw tool responses.
function clean(value: unknown, depth = 0): unknown {
  if (depth > 8) return null;
  if (typeof value === "string") return value.slice(0, 600)
    .replace(/\b[^\s@]+@[^\s@]+\.[^\s@]+/g, "[email]")
    .replace(/https?:\/\/\S+/gi, "[url]");
  if (Array.isArray(value)) return value.map(v => clean(v, depth + 1));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !/^(prompt|system|content|response|raw|messages|quote|transcript|records|source|excerpt|body|note|text|headers|thinking|reasoning|password|secret|authorization|token|key_material)$/i.test(key))
    .map(([k, v]) => [k, clean(v, depth + 1)]));
}
export function reviewTrace(stage: string, detail: unknown) {
  const run = runs.getStore();
  if (run) run.trace.events.push({ stage, ms: Date.now() - run.start, detail: clean(detail) });
}

export function traceInference(stage: string, started: number, result?: { inputTokens: number; outputTokens: number }) {
  const trace = runs.getStore()?.trace;
  if (!trace) return;
  trace.calls++;
  trace.inputTokens += result?.inputTokens ?? 0;
  trace.outputTokens += result?.outputTokens ?? 0;
  reviewTrace("inference", { name: stage, durationMs: Date.now() - started, ok: !!result,
    inputTokens: result?.inputTokens ?? null, outputTokens: result?.outputTokens ?? null });
}

export async function withReviewTrace<T>(fn: () => Promise<T>) {
  const start = Date.now();
  const trace: ReviewTrace = { version: 1, calls: 0, inputTokens: 0, outputTokens: 0, durationMs: 0, events: [] };
  return runs.run({ start, trace }, async () => {
    try {
      const value = await fn();
      return { value, trace };
    } finally {
      trace.durationMs = Date.now() - start;
    }
  });
}
