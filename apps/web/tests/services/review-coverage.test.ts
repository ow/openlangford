import { describe,expect,it,vi } from "vitest";
import { coverageState, coverageAcknowledged, coverageToken, coverageScope, recordEvidenceHref, type PageReview } from "../../app/lib/page-review-types";
import { setPageReview } from "../../app/services/page-reviews.server";

const review = (issue: string | null): PageReview & {revision:string} => ({revision:"123",path:"/matters/test",kind:"matters",title:"Test",status:null,note:null,reviewed_at:null,ai_flags:[],ai_page_issue:issue,ai_summary:null,ai_entries:3,ai_checked_at:"2027-01-01T00:00:00Z",agent_note:null,agent_at:null});
describe("review coverage",()=>{
  it("distinguishes ordinary quick checks, known gaps and genuinely unverified matters",()=>{
    const path = "/matters/test";
    expect(coverageState(null)).toBe("unverified");
    expect(coverageState(review(null))).toBe("checked");
    expect(coverageScope(review(null))).toContain("scope not recorded");
    expect(coverageState(review("Coverage checked: claims compared"))).toBe("checked");
    expect(coverageState(review("Coverage incomplete: only page claims compared"))).toBe("incomplete");
    expect(coverageState(review("Couldn’t verify this topic: no evidence"))).toBe("unverified");
    expect(coverageState(review("Coverage verified: all relevant outcomes checked"))).toBe("verified");
    expect(coverageAcknowledged(path,review(null))).toBe(true);
    expect(coverageAcknowledged(path,review("Coverage incomplete: later outcomes missing"))).toBe(true);
    const unknown = review("Couldn’t verify this topic: no evidence");
    expect(coverageAcknowledged(path,unknown,"old")).toBe(false);
    expect(coverageAcknowledged(path,unknown,coverageToken(unknown))).toBe(true);
    expect(coverageAcknowledged(path,null,"unchecked")).toBe(true);
    expect(coverageAcknowledged(path,null)).toBe(false);
    expect(coverageAcknowledged("/meetings/test",null)).toBe(true);
    expect(coverageAcknowledged("/meetings/test",unknown)).toBe(true);
  });
  it("rejects review in the shared persistence service without acknowledgement; accepts current token only",async()=>{
    const current=review("Couldn’t verify this topic: no evidence");
    const query:any={eq:vi.fn(()=>query),is:vi.fn(()=>query),maybeSingle:vi.fn(async()=>({data:current,error:null})),select:vi.fn(()=>query),update:vi.fn(()=>query)};
    const db:any={from:vi.fn(()=>query)};
    const input={path:current.path,status:"reviewed" as const,title:null,note:null,userId:"staff"};
    await expect(setPageReview(db,input)).rejects.toThrow(/Acknowledge/);
    await expect(setPageReview(db,{...input,coverageAck:"old"})).rejects.toThrow(/Acknowledge/);
    expect(query.update).not.toHaveBeenCalled();
    await setPageReview(db,{...input,coverageAck:current.ai_checked_at});
    expect(query.update).toHaveBeenCalledTimes(1);
    expect(query.eq).toHaveBeenCalledWith("ai_checked_at",current.ai_checked_at);
    expect(query.eq).toHaveBeenCalledWith("xmin","123");
    expect(query.eq.mock.calls.some((c: any[]) => c[0] === "ai_flags")).toBe(false);
  });
  it.each(["Coverage checked: claims compared","Coverage incomplete: later outcomes missing",null])("saves an ordinary check in one write: %s",async(issue)=>{
    const current=review(issue);
    const query:any={eq:vi.fn(()=>query),is:vi.fn(()=>query),maybeSingle:vi.fn(async()=>({data:current,error:null})),select:vi.fn(()=>query),update:vi.fn(()=>query)};
    const db:any={from:vi.fn(()=>query)};
    await setPageReview(db,{path:current.path,status:"reviewed",title:null,note:null,userId:"staff"});
    expect(query.update).toHaveBeenCalledTimes(1);
    expect(query.eq).toHaveBeenCalledWith("xmin","123");
  });
  it("preserves single-click review of non-Matter pages without check scope", async()=>{
    const query:any={eq:vi.fn(()=>query),maybeSingle:vi.fn(async()=>({data:null,error:null})),select:vi.fn(()=>query),insert:vi.fn(async()=>({error:null}))};
    const db:any={from:vi.fn(()=>query)};
    await setPageReview(db,{path:"/meetings/test",status:"reviewed",title:null,note:null,userId:"staff"});
    expect(query.insert).toHaveBeenCalledTimes(1);
    await expect(setPageReview(db,{path:"/matters/test",status:"reviewed",title:null,note:null,userId:"staff"})).rejects.toThrow(/Acknowledge/);
  });
  it("sets aside agreed flags without inventing fixes or ratings in the review write",async()=>{
    const current={...review(null),status:"fixed",ai_flags:[{key:null,problem:"wrong_detail",reason:"Wrong detail",excerpt:"",verdict:"agree",fixed:false}]};
    const query:any={eq:vi.fn(()=>query),is:vi.fn(()=>query),maybeSingle:vi.fn(async()=>({data:current,error:null})),select:vi.fn(()=>query),update:vi.fn(()=>query)};
    const db:any={from:vi.fn(()=>query)};
    const input={path:current.path,status:"reviewed" as const,title:null,note:null,userId:"staff",coverageAck:current.ai_checked_at,setAside:true};
    await setPageReview(db,input);
    expect(query.update.mock.calls[0][0].ai_flags).toEqual([{...current.ai_flags[0],setAside:true}]);
    current.ai_flags[0].verdict=null as any;
    await expect(setPageReview(db,input)).rejects.toThrow(/flags are still open/);
    expect(query.update).toHaveBeenCalledTimes(1);
  });
  it("links only known record reference shapes",()=>{
    const research={verdict:"contradicted" as const,explanation:"",quote:"",ref:"javascript:alert(1)"};
    expect(recordEvidenceHref("/matters/test",research)).toBeNull();
    expect(recordEvidenceHref("/matters/test",{...research,ref:"report:42:7"})).toContain("ref=report%3A42%3A7");
  });
});

it("asks for an acknowledgement until a topic's investigation has finished, and never for one that did", () => {
  const path = "/matters/test";
  const row = (status: string | null) => ({ path, kind: "matters", ai_checked_at: "2027-01-01T00:00:00Z", ai_page_issue: "Coverage checked: 3 entries compared with the available records.",
    ai_investigation: status ? { version: 1, status, job: 1, digest: "d", queued_at: "2027-01-01T00:00:00Z" } : null }) as unknown as PageReview;
  for (const status of ["queued", "failed", "stale", "incomplete"]) {
    expect(coverageAcknowledged(path, row(status))).toBe(false);
    expect(coverageAcknowledged(path, row(status), "old")).toBe(false);
    expect(coverageAcknowledged(path, row(status), coverageToken(row(status)))).toBe(true);
  }
  for (const status of ["complete", null]) expect(coverageAcknowledged(path, row(status))).toBe(true);
  expect(coverageAcknowledged("/meetings/test", row("queued"))).toBe(true);
});
