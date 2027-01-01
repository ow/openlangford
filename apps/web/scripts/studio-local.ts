import { execFile } from "node:child_process";
import type { ProviderRequest, ProviderResult } from "../app/services/ai/providers/types";
import { traceInference } from "../app/services/review-trace.server";

export async function local(request: ProviderRequest): Promise<ProviderResult> {
  const start = Date.now();
  let result: ProviderResult | undefined;
  try {
    result = await invoke(request);
    return result;
  } finally {
    traceInference(request.jsonSchema?.name ?? "text", start, result);
  }
}

function invoke({ model, system, prompt, signal, jsonSchema }: ProviderRequest): Promise<ProviderResult> {
  // Use the same fixed loopback adapter as the pipeline. Never put evidence in argv.
  return new Promise((resolve, reject) => {
    // The app augments ProcessEnv with required Cloudflare bindings. This child
    // is local and must not inherit those bindings or database credentials.
    const env: NodeJS.ProcessEnv = Object.create(null);
    Object.assign(env, { PATH: process.env.PATH, PYTHONPATH: process.env.PYTHONPATH,
      PYTHON_DOTENV_DISABLED: "1", OPENAI_API_KEY: "", AI_USAGE_LOGGING: "false" });
    const child = execFile(process.env.PIPELINE_PYTHON!, ["-m", "pipeline.ai.staff_worker"],
      { signal, maxBuffer: 1_000_000, timeout: 575000,
        env,
      }, (error, stdout) => {
        try {
          if (error) throw error;
          const value = JSON.parse(stdout);
          if (!value.text || value.error) throw new Error("No local answer");
          resolve(value);
        } catch { reject(new Error("Local page inference failed")); }
      });
    child.stdin!.on("error", reject);
    child.stdin!.end(JSON.stringify({ model, system, prompt, jsonSchema }));
  });
}
