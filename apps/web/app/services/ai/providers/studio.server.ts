import { getSql, type SqlEnv } from "../../../db/index.server";
import { AiError } from "../errors";
import { defaultSleep } from "../retry";
import type { ProviderRequest, ProviderResult } from "./types";

export const STUDIO_MODEL = "muse-glimmer-1.5:latest";

/** Only called inside a moderator action. The Studio claims work outbound.
 * Use DELETE RETURNING, not a cacheable Hyperdrive SELECT. Never forward
 * headers, credentials or an arbitrary endpoint to the model. */
export async function studioGenerate(env: SqlEnv, req: ProviderRequest): Promise<ProviderResult> {
  const { model, system, prompt, jsonSchema, signal } = req;
  signal.throwIfAborted();
  if (model !== STUDIO_MODEL) throw new AiError("config", "Unexpected Studio model");
  // The two casts keep postgres.js from encoding the JSON string a second time.
  const sql = getSql(env);
  let id: string | undefined;
  try {
    const payload = JSON.stringify({ model, system, prompt, jsonSchema });
    const [row] = await sql`insert into langford_inference.requests (payload) values (${payload}::text::jsonb)
      returning id, pg_notify('langford_inference_ready', '')`;
    id = String(row.id);
    // Large record checks can take minutes. Fail quickly if the Studio is
    // absent, but give an active model time to read the complete record.
    const start = Date.now();
    for (;;) {
      await defaultSleep(Date.now() - start < 10_000 ? 1000 : 3000);
      signal.throwIfAborted();
      const [result] = await sql`delete from langford_inference.requests
        where id = ${id} and (answer is not null or
          (claimed_at is null and created_at < now() - interval '45 seconds'))
        returning answer`;
      if (!result) continue;
      id = undefined;
      signal.throwIfAborted();
      const value = result.answer;
      if (value === null) throw new AiError("timeout", "The Studio did not pick up the review");
      if (!value || typeof value.text !== "string" || !Number.isInteger(value.inputTokens) || !Number.isInteger(value.outputTokens)) {
        throw new AiError("incomplete", "Studio generation failed");
      }
      return value;
    }
  } finally {
    if (id) await sql`delete from langford_inference.requests where id = ${id}`.catch(() => {});
    await sql.end({ timeout: 1 }).catch(() => {});
  }
}
