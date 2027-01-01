import { studioSnapshot } from "../../scripts/studio-snapshot";
import { expect, it, vi } from "vitest";
import { enqueueStudioCheck } from "~/services/studio-check.server";

function db(error: object | null = null) {
  const insert = vi.fn(async () => ({ error }));
  const builder = { insert, select: () => builder, order: () => builder, limit: () => builder,
    maybeSingle: async () => ({ data: { id: 1 } }) };
  return { db: { from: () => builder } as any, insert };
}

it("saves only an internal path, never a browser session or a remote host", async () => {
  const { db: client, insert } = db();
  await enqueueStudioCheck(client, "/meetings/example", "staff");
  expect(insert).toHaveBeenCalledWith({ municipality_id: 1, job_type: "check_page", args: { path: "/meetings/example" },
    requested_by: "staff", priority: 10, max_attempts: 2 });
  for (const path of ["//other.example", "/meetings/..", "/meetings/abc?token=x", "/meetings/%2e%2e", "/admin", "/meetings/a\\b"]) {
    await expect(enqueueStudioCheck(client, path, "staff")).rejects.toThrow();
  }
  expect(insert).toHaveBeenCalledTimes(1);
});

it("coalesces the active-job conflict but reports other errors", async () => {
  await enqueueStudioCheck(db({ code: "23505" }).db, "/meetings/a", "staff");
  await expect(enqueueStudioCheck(db({ code: "08003" }).db, "/meetings/a", "staff")).rejects.toThrow();
});

it("bypasses stale address HTML and refuses a digest after the lead changed during Check", async () => {
  const url = new URL("https://openlangford.ca/properties/2895-west-shore-parkway");
  let lead = "Council gave three readings.";
  const load = vi.fn(async () => new Response(
    `<main><h1>2895 West Shore Parkway</h1><p>${lead}</p></main><script>${Math.random()}</script>`));
  const page = studioSnapshot(url, load);
  await page.render(new Request(url));
  expect(load).toHaveBeenCalledWith(new URL("?review=1", url), expect.anything());
  await expect(page.checkedDigest()).resolves.toMatch(/^[a-f0-9]{64}$/);
  lead = "Council adopted the bylaw.";
  await expect(page.checkedDigest()).rejects.toThrow("Page changed while checking");
});

it("reports a queued address's actual dependency and a safe stale-result retry reason", async () => {
  const { latestStudioCheck } = await import("~/services/studio-check.server");
  const pending = (status:string, fixing=false, lead=false, last_error:string|null=null) => {
    const client = {
      from(table:string) {
        const selected = { status, requested_at: "2027-01-01", last_error };
        let row: unknown = table==="properties" ? {id:735} : table==="page_reviews" ? {status:fixing?"fixing":"fixed"} : selected;
        const q = {
          select:()=>q, order:()=>q, limit:()=>q,
          eq:(field:string,value:string) => {
            if (table==="pipeline_jobs" && field==="job_type" && value==="property_lead") row=lead?{id:22}:null;
            return q;
          },
          in:()=>q, maybeSingle:async()=>({data:row,error:null}),
        };
        return q;
      },
    };
    return client as any;
  };
  const path="/properties/west";
  expect(await latestStudioCheck(pending("queued",false,true),path)).toEqual({status:"queued",wait:"lead",failure:null});
  expect(await latestStudioCheck(pending("queued",true,true),path)).toEqual({status:"queued",wait:"edit",failure:null});
  expect(await latestStudioCheck(pending("queued"),path)).toEqual({status:"queued",wait:null,failure:null});
  expect(await latestStudioCheck(pending("failed",false,false,"Address changed while checking"),path)).toMatchObject({status:"failed",failure:expect.stringContaining("kept changing")});
  expect(await latestStudioCheck(pending("failed",false,false,"unfiltered private error"),path)).toMatchObject({status:"failed",failure:null});
});
