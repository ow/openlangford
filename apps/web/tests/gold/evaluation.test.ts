import { describe, expect, it, vi } from "vitest";
import { readOnlyFetch } from "../../scripts/gold-readonly";
import { selectHeldOut, score } from "../../scripts/gold-evaluation";
import type { Assessment, GoldLabel } from "../../scripts/gold-evaluation";
describe("gold harness", () => {
  it("blocks writes and foreign targets, permits known read-only RPCs", async () => {
    const base = vi.fn(async () => new Response("[]"));
    const get = readOnlyFetch("http://localhost:1234", base);
    await get("http://localhost:1234/rest/v1/matters");
    await get("http://localhost:1234/rest/v1/rpc/match_review_examples", { method: "POST" });
    await expect(get("http://localhost:1234/rest/v1/matters", {method: "DELETE"})).rejects.toThrow();
    await expect(get("http://localhost:1234/rest/v1/rpc/erase", {method: "POST"})).rejects.toThrow();
    await expect(get("http://localhost:1234/rest/v1/private")).rejects.toThrow();
    await expect(get("https://example.com/rest/v1/matters")).rejects.toThrow();
    expect(base).toHaveBeenCalledTimes(2);
  });
  it("draws reproducibly across populated strata, excludes development cases", () => {
    const rows = Array.from({length: 150}, (_,i)=>({path:"/matters/m-"+i,firstDate:i%2 ? "2011-02-01" : "2023-02-01",kind:i%3?"permit":"budget",entries:i%16}));
    const sample = selectHeldOut(rows,new Set(["/matters/m-0"]),"seed",100);
    expect(sample).toEqual(selectHeldOut([...rows].reverse(),new Set(["/matters/m-0"]),"seed",100));
    expect(sample.some(c=>c.path==="/matters/m-0")).toBe(false);
    expect(new Set(sample.map(c=>c.path)).size).toBe(100);
    expect(sample.filter(c=>c.secondLabel)).toHaveLength(20);
    expect(()=>selectHeldOut(rows,new Set(),"seed",200)).toThrow();
  });
  it("doesn't mistake abstentions or failed checks for verified clean and demands completed human labels",()=>{
    const gold: GoldLabel[] = [{path:"/matters/x",human:"human",complete:true,errors:[{id:"x",type:"missing outcome",material:true,citation:"minutes",description:"missing"}],decoys:[],chronology:[]}];
    const a: Assessment = {path:"/matters/x",arm:"A3",run:0,state:"verified-clean",elapsedMs:100,calls:1,inputTokens:5,outputTokens:2,findings:[],chronology:[],abstentions:[]};
    expect(score(gold,[a])).toMatchObject({A3:{verifiedClean:1,missedMaterialOnClean:1,recall:{"missing outcome":{found:0,total:1}}}});
    expect(score(gold,[{...a,state:"failed"}])).toMatchObject({A3:{verifiedClean:0,failed:1,completed:0}});
    expect(score(gold,[{...a,state:"incomplete"}])).toMatchObject({A3:{verifiedClean:0,failed:0,completed:1}});
    expect(()=>score([{...gold[0],complete:false}],[a])).toThrow();
    expect(()=>score([...gold,{...gold[0],path:"/matters/y"}],[a])).toThrow(/Missing/);
    expect(()=>score(gold,[a,{...a,run:1},{...a,run:1}])).toThrow(/duplicate/);
    expect(()=>score(gold,[{...a,abstentions:[{couldSettle:true}]}])).toThrow(/abstention/);
  });
});

import { GoldCassette } from "../../scripts/gold-cassette";
describe("frozen request evidence", () => {
  it("records data, shares identical frozen observations across arms, and never falls through on missing evidence", async () => {
    const source = vi.fn(async () => new Response('[{"id":1}]',{headers:{"content-type":"application/json","content-range":"0-0/1","set-cookie":"private"}}));
    const fixture = new GoldCassette({version:1,entries:{}},"capture");
    const captured = fixture.wrap("database",source);
    const u = "https://example.com/rest/v1/sources?select=id";
    const response = await captured(u,{headers:{authorization:"Bearer secret",apikey:"secret",accept:"application/json"}});
    expect(await response.json()).toEqual([{id:1}]);
    expect(response.headers.get("content-range")).toEqual("0-0/1");
    expect(JSON.stringify(fixture.data)).not.toContain("secret");
    expect(response.headers.get("set-cookie")).toBeNull();
    const offline = new GoldCassette(fixture.data,"replay");
    const transport = offline.wrap("database",source);
    const equivalent = await transport("http://127.0.0.1:1/rest/v1/sources?select=id",{headers:{authorization:"Bearer dummy",accept:"application/json"}});
    expect(await equivalent.json()).toEqual([{id:1}]);
    await expect(transport("http://127.0.0.1:1/rest/v1/sources?select=other")).rejects.toThrow("Missing frozen evidence");
    expect(source).toHaveBeenCalledTimes(1);
    expect(offline.gaps).toHaveLength(1);
  });
  it("records blocked access even if caller hides the error", async () => {
    const problems:string[]=[];
    const base=vi.fn(async()=>new Response("[]"));
    const get=readOnlyFetch("http://localhost:1234",base,x=>problems.push(x));
    await get("http://localhost:1234/rest/v1/source_links");
    await get("http://localhost:1234/rest/v1/sources");
    await expect(get("http://localhost:1234/rest/v1/rpc/secret")).rejects.toThrow();
    await expect(get("http://localhost:1234/rest/v1/page_reviews",{method:"PATCH"})).rejects.toThrow();
    expect(problems).toHaveLength(2);
    expect(base).toHaveBeenCalledTimes(2);
  });
});
