import { describe,expect,it,vi } from "vitest";
import { coverageState, coverageAcknowledged, coverageToken, recordEvidenceHref, type PageReview } from "../../app/lib/page-review-types";
import { setPageReview } from "../../app/services/page-reviews.server";

const review = (issue: string | null): PageReview & {revision:string} => ({revision:"123",path:"/matters/test",kind:"matters",title:"Test",status:null,note:null,reviewed_at:null,ai_flags:[],ai_page_issue:issue,ai_summary:null,ai_entries:3,ai_checked_at:"2027-01-01T00:00:00Z",agent_note:null,agent_at:null});
describe("review coverage",()=>{
  it("does not trust historical/no-coverage checks",()=>{
    expect(coverageState(null)).toBe("unverified");
    expect(coverageState(review(null))).toBe("unverified");
    expect(coverageState(review("Coverage incomplete: only page claims compared"))).toBe("incomplete");
    expect(coverageState(review("Coverage verified: all relevant outcomes checked"))).toBe("verified");
    expect(coverageAcknowledged(review(null),"old")).toBe(false);
    expect(coverageAcknowledged(review(null),coverageToken(review(null)))).toBe(true);
    expect(coverageAcknowledged(null,"unchecked")).toBe(true);
    expect(coverageAcknowledged(null)).toBe(false);
  });
  it("rejects review in the shared persistence service without acknowledgement; accepts current token only",async()=>{
    const current=review(null);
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
