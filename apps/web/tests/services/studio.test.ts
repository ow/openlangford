import { expect, it, vi, afterEach } from "vitest";
import { z } from "zod";
import { createAiClient } from "~/services/ai/client.server";
import { resolveAiConfig } from "~/services/ai/config.server";
import { runWithAiRequestContext } from "~/services/ai/usage-sink.server";
import { STUDIO_MODEL } from "~/services/ai/providers/studio.server";
import { HOUSE_RULES } from "~/services/ai/house-rules";

const mocks = vi.hoisted(() => ({ sql: vi.fn(), close: vi.fn(async () => {}) }));
vi.mock("~/db/index.server", () => ({ getSql: () => Object.assign(mocks.sql, { end: mocks.close }) }));

function setup() {
  const paid = vi.fn(async () => ({ text: "cloud", inputTokens: 2, outputTokens: 3 }));
  const onUsage = vi.fn();
  const ai = createAiClient({
    config: resolveAiConfig({ OPENAI_API_KEY: "testing-only" }),
    provider: { name: "openai", generate: paid, stream: vi.fn(), embed: vi.fn() },
    onUsage,
  });
  return { ai, paid, onUsage };
}

afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});

it("isolates concurrent staff and public calls, preserving schema, usage and house rules", async () => {
  const { ai, paid, onUsage } = setup();
  mocks.sql.mockResolvedValueOnce([{ id: "example" }]).mockResolvedValueOnce([{
    answer: { text: '{"text":"local"}', inputTokens: 4, outputTokens: 5 },
  }]);
  const staff = runWithAiRequestContext({ staffStudio: { DATABASE_URL: "not-in-payload" } }, () => {
    expect(ai.modelFor("review")).toBe(STUDIO_MODEL);
    expect(ai.modelFor("answer")).not.toBe(STUDIO_MODEL);
    return ai.json({ stage: "review", prompt: "evidence", schemaName: "draft", schema: z.object({ text: z.string() }) });
  });
  expect(ai.modelFor("review")).not.toBe(STUDIO_MODEL);
  expect((await ai.text({ stage: "review", prompt: "separate" })).text).toBe("cloud");
  expect((await staff).data.text).toBe("local");
  expect(paid).toHaveBeenCalledTimes(1);
  const payload = mocks.sql.mock.calls[0][1];
  expect(payload).not.toContain("not-in-payload");
  expect(JSON.parse(payload)).toMatchObject({ model: STUDIO_MODEL, system: HOUSE_RULES, jsonSchema: { name: "draft" } });
  expect(onUsage).toHaveBeenCalledWith(expect.objectContaining({ provider: "ollama", inputTokens: 4, outputTokens: 5 }));
  expect(mocks.close).toHaveBeenCalled();
});

it("does not pay for a fallback after a worker error", async () => {
  const { ai, paid } = setup();
  mocks.sql.mockResolvedValueOnce([{ id: "example" }]).mockResolvedValueOnce([{ answer: { error: true } }]);
  await expect(runWithAiRequestContext({ staffStudio: {} }, () =>
    ai.text({ stage: "writing", prompt: "check" }))).rejects.toThrow("Studio generation failed");
  expect(paid).not.toHaveBeenCalled();
});

it("cleans up a cancelled request", async () => {
  const { ai, paid } = setup();
  const c = new AbortController();
  mocks.sql.mockImplementationOnce(async () => {
    c.abort();
    return [{ id: "cancelled" }];
  }).mockResolvedValueOnce([]);
  await expect(runWithAiRequestContext({ staffStudio: {} }, () =>
    ai.text({ stage: "verify", prompt: "check", signal: c.signal }))).rejects.toThrow();
  expect(mocks.sql.mock.calls.at(-1)?.[1]).toBe("cancelled");
  expect(paid).not.toHaveBeenCalled();
});

it("reports an unclaimed request without switching providers", async () => {
  const { ai, paid } = setup();
  mocks.sql.mockResolvedValueOnce([{ id: "example" }]).mockResolvedValueOnce([{ answer: null }]);
  await expect(runWithAiRequestContext({ staffStudio: {} }, () =>
    ai.text({ stage: "review", prompt: "check" }))).rejects.toThrow("did not pick up");
  expect(paid).not.toHaveBeenCalled();
});
