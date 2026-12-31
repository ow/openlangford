import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
type Entry = { status: number; headers: [string,string][]; body: string };
export type CassetteData = { version: 1; entries: Record<string,Entry> };
const stable = (v: unknown): unknown => Array.isArray(v) ? v.map(stable) : v !== null && typeof v === "object" ? Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b)).map(([k,value])=>[k,stable(value)])) : v;
async function requestKey(request: Request, scope: string) {
  const url = new URL(request.url);
  // Query order can matter (e.g. repeated order clauses), so preserve it.
  const params = url.pathname + url.search;
  const raw = request.body ? await request.clone().text() : "";
  let body: unknown = raw;
  try { body = stable(JSON.parse(raw)); } catch { /* not JSON */ }
  const headers = ["accept","accept-profile","content-profile","content-type","prefer","range","range-unit"].map(k=>[k,request.headers.get(k)]);
  // Credentials and host names are never serialized; scope separates the anonymous page and database endpoints.
  return scope+":"+request.method+":"+params+":"+createHash("sha256").update(JSON.stringify({headers,body})).digest("hex");
}
export class GoldCassette {
  readonly gaps: string[] = [];
  private readonly pending = new Map<string,Promise<Entry>>();
  constructor(readonly data: CassetteData, readonly mode: "capture" | "replay") {
    if (data.version !== 1 || !data.entries) throw Error("Unknown evidence cassette format");
  }
  static load(file: string, mode: "capture"|"replay") {
    if (mode === "replay" || existsSync(file)) return new GoldCassette(JSON.parse(readFileSync(file,"utf8")),mode);
    return new GoldCassette({version:1,entries:{}},mode);
  }
  save(file: string) {
    if (this.mode !== "capture") throw Error("Replay fixture is immutable");
    writeFileSync(file,JSON.stringify(this.data,null,2),{mode:0o600,flag:"wx"});
  }
  wrap(scope: string, base: typeof fetch): typeof fetch {
    return (async (input: RequestInfo|URL, init?: RequestInit) => {
      const req = new Request(input,init);
      const key = await requestKey(req,scope);
      let entry = this.data.entries[key];
      if (!entry && this.mode === "capture") {
        let p = this.pending.get(key);
        if (!p) {
          p = (async () => {
            const r = await base(req,{redirect:"error"});
            // Reject upstream failures rather than pinning a transient error as evidence.
            if (!r.ok) throw Error("Evidence capture returned "+r.status);
            const headers = ["content-type","content-range","location"].flatMap(k=>r.headers.has(k)?[[k,r.headers.get(k)!] as [string,string]]:[]);
            const e = {status:r.status,headers,body:Buffer.from(await r.arrayBuffer()).toString("base64")};
            this.data.entries[key]=e;
            return e;
          })();
          this.pending.set(key,p);
        }
        try { entry = await p; } catch(error) { this.gaps.push(key); throw error; } finally { this.pending.delete(key); }
      }
      if (!entry) {
        // Some application helpers swallow transport errors; caller must inspect gaps after every case.
        this.gaps.push(key);
        throw Error("Missing frozen evidence request: "+key);
      }
      const bytes = Buffer.from(entry.body,"base64");
      return new Response(req.method==="HEAD" || [204,205,304].includes(entry.status) ? null : bytes,{status:entry.status,headers:entry.headers});
    }) as typeof fetch;
  }
}
