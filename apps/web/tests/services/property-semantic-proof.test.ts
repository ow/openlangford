import { fixtureDates, fixtureProofContracts } from "./fixture-date-bindings";
import { expect, it, vi } from "vitest";
import { checkCitations, type CitationQuestion } from "../../app/services/citation-gate.server";
import { withReviewTrace } from "../../app/services/review-trace.server";

const {json}=vi.hoisted(()=>({json:vi.fn()}));
vi.mock("../../app/services/ai/index.server",()=>({getAiClient:()=>({json:(call:any)=>fixtureProofContracts(call,json(call))})}));

// Recorded operative texts, including the truncated endings in the archive.
// The three Savory proof shapes come from the original failed run and retry.
const vote1954="That Development Variance Permit No. DVP21-0010 be issued to vary the exterior lot line setback to allow the construction of a double garage with suite above at 2601 Savory Road, subject to the site being developed per Appendix A and removal of the shed encroaching on City property prior to issuance of a Building Permit.";
const vote4513="That Council give First Reading to Bylaw No. 1384, as shown in Appendix A attached to this report, to amend the zoning designation of the properties located at 3300, 3306, 3310, 3326, 3328, 3338, 3340 and 3344 Happy Valley Road from GR2 (Greenbelt Residential 2) and RS3 (Residential Small Lot 3) to RS3 (Residential Small Lot 3) and to allow secondary suites on lots 300m2 or greater in area on the subject properties, subject to the following terms and conditions: a) That the owner agrees to provide, as a bonus for increased density, the following contributions per new lot created, prior to";
const vote5091="That Council in regards to the sanitary connection of Strata VIS 2751 at 776 Treanor; 1. Receive the letter from Strata VIS 2751 which permits the following properties to connect to sewer prior to the Strata VIS 2751 connecting as a strata: • 2323 Setchfield Road (lot 1) • 776 Treanor Ave (lot 2) • 772 Treanor Ave (Lot 3) • 766/768 Treanor Ave (lot 4) • 2398 Misty Way (lot 5) 2. Permit and require all 5 properties, as noted above, to pay applicable charges and connect to the sanitary system at the property owners discretion.";
const vote5940="That Council issue Development Variance Permit No. DVP14-0004 for 3300, 3306, 3310, 3326, 3338, 3340, & 3344 Happy Valley Road for the City of Langford to Mike Wignall, Westbrook Consulting Ltd., on behalf of Parsi Developments Ltd. to reduce exterior side yard setbacks for proposed lots 1 and 10 at 3300 Happy Valley Road (and once subdivided will be addressed as 3302 and 3303 Radiant Way) and to vary Subdivision and Development Servicing Bylaw No. 1000 to permit existing overhead Telus and Shaw wiring to remain overhead on Happy Valley Road for the properties at 3300,3306, 3310, 3326,3338, 3340";
const vote6419="That Council issue Development Variance Permit No. DVP15-0004 -2124 to 2177 and 2141 to 2157, 2119, 2123 and 2127 Champions Way; 1405 to 1425 Champions PI for the City of Langford to Ryan Mogensen, Ecoasis Developments LLP on behalf of BM Mountain Golf Course Ltd. to vary the front, interior side and exterior side lot line setbacks as well as the setback required to a lot line adjoining a golf course on 32 newly created and soon-to-be created lots that are situated adjacent to the Bear Mountain (Mountain) golf course at 2119, 2123, 2127, 2124, 2128, 2132, 2136, 2140, 2141, 2144, 2145, 2148, 2149, 2152";
const heading="ITEM 3017 (2021-10-18): DVP21-0010 - 2601 Savory Road";
const question=(id:string,claim:string,number=1954,body=vote1954,title=heading):CitationQuestion=>{
  const quote=body+" | RESULT: CARRIED | MOTION ID: "+number;
  return {id,claim,subject:claim,quote:null,record:"",property:true,relation:"supports",
    parts:[{ref:"motion:"+number,heading:title,quote,record:title+"\n  MOTION: "+quote}]};
};
const fact=(q:CitationQuestion, effect="issued", text=q.timeline?.narrative??q.claim, quote=q.parts![0].quote.split(" | MOTION ID")[0])=>
  ({fact:text,selector:q.parts![0].selector??q.parts![0].ref,quote,effect,instrument:null as null|string,readings:[] as string[]});

function reviewers(cases:CitationQuestion[], proof:(q:CitationQuestion)=>ReturnType<typeof fact>[],
  audit:(id:string)=>string=()=>"established") {
  json.mockReset().mockImplementation(async call=>{
    const input=JSON.parse(call.prompt.split("CASES\n")[1]);
    if(call.schemaName==="property_action_scope"){
      return {data:{claims:input.map((c:any)=>({id:c.id,dates:fixtureDates(c.claim),actions:[{fact:c.claim,kind:"formal_action"}]}))}};
    }
    if(call.schemaName==="citation_entailment")return {data:{verdicts:input.map((c:any)=>({
      id:c.id,verdict:"states",proof:proof(cases.find(q=>q.id===c.id)!),
    }))}};
    if(call.schemaName==="property_completion")return {data:{findings:input.cases.map((c:any)=>({
      id:c.id,siteState:"same_site",siteProof:null,decisionState:audit(c.id),classification:"not_claimed",events:[],unsupportedActions:[],
    }))}};
    throw new Error("Unexpected model call");
  });
}

it("keeps all three Savory positives, including the alternative proof with an extra dated heading",async()=>{
  const headline="Council issued setback variance for garage and suite · “ …"+vote1954.slice(vote1954.indexOf("DVP21"))+" ”";
  const cases=[
    question("matter-980-badge","Approved"),
    question("matter-980-stands","Council issued the variance Oct 18, 2021, subject to conditions."),
    {...question("step-3017","Passed · "+headline),timeline:{badge:"Passed",narrative:headline}},
    question("dated","Council issued the variance Oct 18, 2021, subject to conditions."),
    question("reworded","Council granted the variance.",1954,vote1954.replace("prior to issuance of a Building Permit","before a building permit can be obtained")),
  ];
  reviewers(cases,q=>{
    if(q.timeline)return [fact(q,"vote_outcome","Passed","RESULT: CARRIED"),fact(q)];
    if(q.id!=="dated")return [fact(q)];
    const claim="Council issued the variance Oct 18, 2021";
    const [words,conditions]=vote1954.split(", subject to ");
    return [fact(q,"issued",claim,heading),fact(q,"issued",claim,words),
      fact(q,"direction","subject to conditions","subject to "+conditions+" | RESULT: CARRIED")]
      .map(p=>({...p,instrument:"DVP21-0010"}));
  });
  const {value,trace}=await withReviewTrace(()=>checkCitations(cases));
  expect([...value.values()]).toEqual(cases.map(()=>"states"));
  expect(json.mock.calls.map(c=>c[0].schemaName)).toEqual(["property_action_scope","citation_entailment","property_completion"]);
  const [scope,,audit]=json.mock.calls.map(c=>JSON.parse(c[0].prompt.split("CASES\n")[1]));
  for(const c of scope)expect(Object.keys(c)).toEqual(["id","claim"]);
  expect(JSON.stringify(audit)).not.toContain('"proof"');
  expect(trace.events.filter(e=>e.stage==="property_action_scope_batch")).toHaveLength(1);
  expect(trace.events.find(e=>e.stage==="citation_entailment")?.detail).toEqual(cases.map(q=>expect.objectContaining({
    id:q.id,rawVerdict:"states",verdict:"states",
  })));
});

it("does not second-guess the act or which requirements apply to it on Setchfield, Champions and Happy Valley",async()=>{
  const cases=[
    question("setchfield","Council allowed five properties to connect at their owners’ discretion.",5091,vote5091,"ITEM 9191 (2013): 2323 Setchfield Road"),
    question("champions","Setbacks varied on 32 lots.",6419,vote6419,"ITEM 11255 (2015): Champions Way"),
    question("valley","Bylaw 1384 received first reading.",4513,vote4513,"ITEM 8467 (2012): Happy Valley Road"),
    question("valley-permit","Council issued DVP14-0004.",5940,vote5940,"ITEM 10502 (2014): Happy Valley Road"),
  ];
  reviewers(cases,q=>q.id==="valley"?[{...fact(q,"reading"),readings:["first"],instrument:"Bylaw 1384"}]
    :[fact(q,q.id==="setchfield"?"direction":"issued")]);
  expect(Object.fromEntries(await checkCitations(cases))).toEqual({setchfield:"states",champions:"states",valley:"states","valley-permit":"states"});
});

it("distinguishes a genuine precondition from approval of another stage, and explains every veto",async()=>{
  const cases=[
    question("precondition","The permit was issued.",1,"That Council withhold issuance of DVP21-0010 until the shed is removed."),
    question("wrong-stage","The building permit was issued."),
    question("wrong-file","DVP21-0011 was issued."),
    question("invented-quote","The permit was issued."),
    question("wrong-instrument","The permit was issued."),
  ];
  reviewers(cases,q=>[{...fact(q),...(q.id==="invented-quote"?{quote:"An invented proof of issuance"}:{}),
    ...(q.id==="wrong-instrument"?{instrument:"DVP21-0011"}:{})}],id=>id==="precondition"?"condition_pending":"different_stage");
  const incomplete=vi.fn();
  const {trace}=await withReviewTrace(()=>checkCitations(cases,undefined,incomplete));
  const final=trace.events.find(e=>e.stage==="citation_entailment")?.detail;
  expect(final).toMatchObject([
    {id:"precondition",rawVerdict:"states",reason:"condition_pending",verdict:"only_proposes"},
    {id:"wrong-stage",rawVerdict:"states",reason:"action_different_stage",verdict:"does_not_state"},
    {id:"wrong-file",rawVerdict:null,reason:"different_file",verdict:"does_not_state"},
    {id:"invented-quote",rawVerdict:"states",reason:"quote_not_contiguous",verdict:"does_not_state"},
    {id:"wrong-instrument",rawVerdict:"states",reason:"instrument_not_in_vote",verdict:"does_not_state"},
  ]);
  expect(incomplete.mock.calls).toEqual([["invented-quote"]]);
});

it.each(["timeout","missing","invented"])("records a failed claim-only pass as incomplete, never a source rejection: %s",async failure=>{
  const q=question("status","The permit was issued.");
  json.mockReset().mockImplementation(async()=>{
    if(failure==="timeout")throw {kind:"timeout"};
    return {data:{claims:failure==="missing"?[]:[{id:q.id,dates:[],actions:[{fact:"Not on the page",kind:"formal_action"}]}]}};
  });
  const incomplete=vi.fn();
  const {trace}=await withReviewTrace(()=>checkCitations([q],undefined,incomplete));
  expect(incomplete.mock.calls).toEqual([[q.id]]);
  expect(trace.events.find(e=>e.stage==="citation_entailment")?.detail).toMatchObject([
    {id:q.id,phase:"claim_scope",rawVerdict:null,reason:failure==="timeout"?"scope_inference_failed":"missing_or_invalid_scope"},
  ]);
  expect(json.mock.calls.every(c=>c[0].schemaName==="property_action_scope")).toBe(true);
});

it("repairs the original Champions Way result-only proof, accepting the date separately from the repaired operative words",async()=>{
  const title="ITEM 11255 (2015-05-19): DEVELOPMENT VARIANCE PERMIT";
  const q=question("matter-2896-stands","Where the page says the topic \"Setback variances for lots on Champions Way and Champions Place\" stands: Setback variances approved May 19, 2015.",6419,vote6419,title);
  const date=fact(q,"recorded_fact","May 19, 2015","ITEM 11255 (2015-05-19)");
  let attempts=0;
  reviewers([q],c=>[
    {...fact(c,"issued","Setback variances approved",++attempts===1?"RESULT: CARRIED":c.parts![0].quote),instrument:"DVP15-0004"},date,
  ]);
  const incomplete=vi.fn();
  const {value,trace}=await withReviewTrace(()=>checkCitations([q],undefined,incomplete));
  expect(value.get(q.id)).toBe("states");
  expect(attempts).toBe(2);
  expect(incomplete).not.toHaveBeenCalled();
  expect(trace.events.filter(e=>e.stage==="citation_attempt").map(e=>e.detail)).toMatchObject([
    {rawVerdict:"states",reason:"action_words_missing",verdict:"malformed"},
    {rawVerdict:"states",verdict:"states"},
  ]);
  expect(json.mock.calls[2][0].prompt).toContain("A printed result alone does not establish what was decided");
});

it("does not accept a wrong date, a second vote's date, or dated heading alone as proof of issuance",async()=>{
  const title="ITEM 11255 (2015-05-19): DEVELOPMENT VARIANCE PERMIT";
  const main=question("main","Setback variances approved 19 May 2015.",6419,vote6419,title);
  const wrong=question("wrong-date","Setback variances approved May 4, 2015.",6419,vote6419,title);
  const other=question("other-vote","Setback variances approved May 4, 2015.",6419,vote6419,title);
  other.parts!.push(...question("neighbor","Notice requested",1,"That Council request notice of the variance.","ITEM 11013 (2015-05-04): VARIANCE NOTICE").parts!);
  const lonely=question("heading-alone","Setback variances approved 2015-05-19.",6419,vote6419,title);
  const cases=[main,wrong,other,lonely];
  reviewers(cases,q=>{
    const source=q.id==="other-vote"?q.parts![1]:q.parts![0];
    const date=fact(q,"recorded_fact",q.claim.split("approved ")[1]!,source.heading.split(":")[0]);
    date.selector=source.ref;
    return q.id==="heading-alone"?[date]:[fact(q,"issued","Setback variances approved"),date];
  });
  const incomplete=vi.fn();
  const {value,trace}=await withReviewTrace(()=>checkCitations(cases,undefined,incomplete));
  expect(Object.fromEntries(value)).toEqual({main:"states","wrong-date":"does_not_state","other-vote":"does_not_state","heading-alone":"does_not_state"});
  expect(incomplete.mock.calls.map(([id])=>id)).toEqual(["other-vote","heading-alone"]);
  expect(trace.events.find(e=>e.stage==="citation_entailment")?.detail).toMatchObject([
    {id:"main",verdict:"states"},{id:"wrong-date",reason:"record_date_mismatch"},
    {id:"other-vote",reason:"missing_date"},{id:"heading-alone",reason:"missing_date"},
  ]);
});

it("classifies the same claim only once across independent evidence retries",async()=>{
  const q=question("notice","Public hearing notice for Happy Valley Road attached housing",22,"Public hearing notice for Happy Valley Road attached housing. The hearing is scheduled for October 5.");
  q.parts![0].ref="section:22";
  q.parts![0].quote=q.parts![0].quote.split(" | RESULT: CARRIED")[0];
  q.parts![0].record=q.parts![0].heading+"\n"+q.parts![0].quote;
  reviewers([q],c=>[fact(c,"recorded_fact")],()=>"not_claimed");
  const session={actionScopes:new Map()};
  const incomplete=vi.fn();
  // Even if the claim-only reader called the notice a formal action,
  // positive evidence plus the second reading of the notice is enough.
  expect((await checkCitations([q],undefined,incomplete,session)).get(q.id)).toBe("states");
  const reopened={...q,parts:[{...q.parts![0],ref:"section:23"}]};
  json.mockReset().mockImplementation(async call=>{
    const input=JSON.parse(call.prompt.split("CASES\n")[1]);
    if(call.schemaName==="citation_entailment")return {data:{verdicts:[{id:q.id,verdict:"states",proof:[fact(reopened,"recorded_fact")]}]}};
    if(call.schemaName==="property_completion")return {data:{findings:input.cases.map((c:any)=>({
      id:c.id,siteState:"not_supplied",siteProof:null,decisionState:"not_claimed",classification:"not_claimed",events:[],unsupportedActions:[],
    }))}};
    throw new Error("Scope must not be classified again on another source");
  });
  const {value,trace}=await withReviewTrace(()=>checkCitations([reopened],undefined,incomplete,session));
  expect(value.get(q.id)).toBe("states");
  expect(incomplete).not.toHaveBeenCalled();
  expect(trace.events.find(e=>e.stage==="property_action_scope")?.detail).toMatchObject({id:q.id,reused:true,kinds:["formal_action"]});
});

it("does not mark a true vote for another property verified, separately from its actual decision",async()=>{
  const cases=[
    {...question("other","Council approved the campus agreement.",11,"That Council approve the development agreement for 798 Goldstream Avenue."),propertyAddress:"2739 Claude Road"},
    {...question("applicable","Council approved the campus agreement.",12,"That Council approve the development agreement for 798 Goldstream Avenue including 2739 Claude Road."),propertyAddress:"2739 Claude Road"},
    {...question("unknown","Council approved the campus agreement.",13,"That Council approve the campus development agreement."),propertyAddress:"2739 Claude Road"},
  ];
  reviewers(cases,c=>[fact(c,"other_decision")]);
  const semanticallyCorrect=json.getMockImplementation()!;
  json.mockImplementation(async call=>{
    const result=await semanticallyCorrect(call);
    if(call.schemaName==="property_completion"){
      const payload=JSON.parse(call.prompt.split("CASES\n")[1]);
      for(const f of result.data.findings){
        f.siteState=f.id==="other"?"other_site":f.id==="unknown"?"unresolved":"same_site";
        const c=payload.cases.find((c:any)=>c.id===f.id);
        const source=payload.sources.find((s:any)=>s.id===c.sources[0]);
        f.siteProof=f.siteState==="same_site"?{source:source.id,quote:"including 2739 Claude Road",basis:"explicit_address",explanation:"It expressly includes this civic address."}:null;
      }
      expect(call.prompt).toContain('"propertyAddress":"2739 Claude Road"');
    }
    if(call.schemaName==="citation_entailment") expect(call.prompt).toContain('"propertyAddress":"2739 Claude Road"');
    return result;
  });
  const incomplete=vi.fn();
  const {value,trace}=await withReviewTrace(()=>checkCitations(cases,undefined,incomplete));
  expect(Object.fromEntries(value)).toEqual({other:"does_not_state",applicable:"states",unknown:"does_not_state"});
  expect(trace.events.filter(e=>e.stage==="completion_finding").map(e=>e.detail)).toMatchObject([
    {id:"other",siteState:"other_site",decisionState:"established",verdict:"does_not_state"},
    {id:"applicable",siteState:"same_site",decisionState:"established",verdict:"states"},
    {id:"unknown",siteState:"unresolved",decisionState:"established",verdict:"does_not_state"},
  ]);
  expect(incomplete).not.toHaveBeenCalled();
});

it("accepts a numbered permit from the exact motion heading when the operative motion names no number",async()=>{
  const title="ITEM 3017 (2021-10-18): DVP21-0011 - 2601 Savory Road";
  const body="That Council issue the Development Variance Permit for 2601 Savory Road.";
  const cases=[
    question("heading-number","DVP21-0011 was issued",11,body,title),
    question("another-number","DVP21-0011 was issued",12,body.replace("Permit for","Permit DVP21-0010 for"),title),
    question("ambiguous-heading","DVP21-0011 was issued",13,body,title+" and DVP21-0010"),
    question("invented-number","DVP21-0011 was issued",14,body,"ITEM 3018 (2021-10-18): Variance"),
  ];
  reviewers(cases,q=>[{...fact(q),instrument:"DVP21-0011"}]);
  expect(Object.fromEntries(await checkCitations(cases))).toEqual({
    "heading-number":"states","another-number":"does_not_state","ambiguous-heading":"does_not_state","invented-number":"does_not_state",
  });
});

it("rejects a false correction from a carried proposal even when the initial relation and extracted replacement are overoptimistic",async()=>{
  const original="Council agreed to consider adopting Bylaw 2120.";
  const replacement="Council adopted Bylaw 2120.";
  const heading="ITEM 3017 (2021-10-18): Bylaw No. 2120";
  const proposal="That Council consider adopting Bylaw 2120.";
  const record=heading+"\n"+proposal+"\nCARRIED.";
  const cases:CitationQuestion[]=[
    {id:"contra",claim:original,relation:"contradicts",quote:proposal,record,property:true},
    {id:"fix",claim:"Original statement: "+original+" Correction: "+replacement,relation:"correction",quote:proposal,record,property:true,subject:original},
  ];
  json.mockReset().mockImplementation(async call=>{
    const payload=JSON.parse(call.prompt.split("CASES\n")[1]);
    if(call.schemaName==="property_relation_audit")return {data:{findings:payload.map((c:any)=>({
      id:c.id,verdict:"states",assertion:replacement,quote:proposal,removalOnly:false,
    }))}};
    if(call.schemaName==="property_action_scope")return {data:{claims:payload.map((c:any)=>({id:c.id,dates:fixtureDates(c.claim),actions:[{fact:c.claim,kind:"formal_action"}]}))}};
    if(call.schemaName==="citation_entailment")return {data:{verdicts:payload.map((c:any)=>({
      id:c.id,verdict:"states",...(c.requireProof?{proof:[{fact:c.claim,selector:"quoted_record",quote:proposal,
        effect:"adopted",instrument:"Bylaw 2120",readings:[]}]}:{}),
    }))}};
    if(call.schemaName==="property_completion")return {data:{findings:payload.cases.map((c:any)=>({
      id:c.id,siteState:"not_supplied",siteProof:null,decisionState:"only_proposed",classification:"not_claimed",events:[],unsupportedActions:[],
    }))}};
    throw new Error("unknown schema");
  });
  const incomplete=vi.fn();
  expect(Object.fromEntries(await checkCitations(cases,undefined,incomplete))).toEqual({contra:"only_proposes",fix:"only_proposes"});
  expect(incomplete).not.toHaveBeenCalled();
  const stages=json.mock.calls.map(([c])=>c.schemaName);
  expect(stages).toEqual(["citation_entailment","property_relation_audit","property_action_scope","citation_entailment","property_completion"]);
  // Even optimistic judgments cannot authorize an edit on a record that
  // disagrees with itself about which stage its exact vote reached.
  const conflictHeading="ITEM 3017 (2021-10-18): Bylaw No. 2120 (FIRST READING)";
  const adopted="That Council adopt Bylaw No. 2120.";
  const conflicting=cases.map(q=>({...q,subject:replacement,quote:adopted+" | RESULT: CARRIED",
    heading:conflictHeading,record:conflictHeading+"\n  MOTION: "+adopted+" | RESULT: CARRIED"}));
  json.mockClear();
  expect(Object.fromEntries(await checkCitations(conflicting))).toEqual({contra:"does_not_state",fix:"does_not_state"});
  expect(json).not.toHaveBeenCalled();
});

it("keeps the primary vote's original line layout, casing and printed outcome without borrowing the next motion's result",async()=>{
  const {markPassages,citedPassages}=await import("../../app/services/property-passages.server");
  const {decisionBlocks}=await import("../../app/services/record-decisions.server");
  const title="SECTION 300 (2021-10-18): Unattached minutes of Special Council";
  const forms=[
    ["that Council issue the permit.","Carried."],
    ["That the Committee recommend approval.","Motion carried."],
    ["THAT Council issue the permit.","**Carried.**"],
    ["That Council approve the permit.","APPROVED."],
  ];
  for(const [body,outcome] of forms){
    const raw="MOVED BY: Councillor Allen\nSECONDED: Councillor Brown\n\n"+body+"\n\n"+outcome+"\n\nThat Council defer a different permit.\n\nDefeated.";
    const own=new Map();
    markPassages(own,"section:300",title,raw.replace(/\s+/g," "),[],10,raw);
    const first=citedPassages(new Map([["test",own]]),"test",["section:300/1"])[0];
    expect(first.quote).toContain(body+"\n\n"+outcome);
    expect(first.quote).not.toContain("a different permit");
    const q={...question("ok","The permit decision passed"),parts:[first],timeline:{badge:"Passed",narrative:"The permit decision passed"}};
    reviewers([q],c=>[fact(c,"other_decision",q.claim,body),fact(c,"vote_outcome","Passed",outcome)]);
    expect((await checkCitations([q])).get(q.id)).toBe("states");
  }
  expect(decisionBlocks("That Council discussed an earlier motion which carried forward to the following meeting.","property")).toEqual([]);
  const raw="That Council issue permit A.\n\nDefeated.\n\nThat Council issue permit B.\n\nCarried.";
  const own=new Map();
  markPassages(own,"section:300",title,raw.replace(/\s+/g," "),[],10,raw);
  const first=citedPassages(new Map([["test",own]]),"test",["section:300/1"])[0];
  const q={...question("wrong","Permit A was issued."),parts:[first]};
  reviewers([q],c=>[fact(c,"issued",q.claim,"That Council issue permit A.")]);
  expect((await checkCitations([q])).get(q.id)).toBe("does_not_state");
});

it("reconsiders a Bearspaw notice mislabel without letting a carried agreement establish a completed sale",async()=>{
  const notice=question("item-285","Notice of Intent · Notices of intent were listed for several development variance permit applications and a temporary use application.",285,
    "That Council: 1. Receive the report listing the notices of intent for several development variance permit applications and a temporary use application. 2. Direct staff to schedule the hearings.");
  const sale=question("sale","Council sold the parcel.",27,"That Council enter into an agreement to sell the parcel.");
  let classifications=0;
  json.mockReset().mockImplementation(async call=>{
    const payload=JSON.parse(call.prompt.split("CASES\n")[1]);
    if(call.schemaName==="property_action_scope"){
      classifications++;
      expect(payload.map((c:any)=>Object.keys(c))).toEqual([["id","claim"],["id","claim"]]);
      return {data:{claims:payload.map((c:any)=>({id:c.id,dates:fixtureDates(c.claim),actions:
        c.id===notice.id&&classifications===2?[]:[{kind:"implementation",fact:c.claim}]}))}};
    }
    if(call.schemaName==="citation_entailment"){
      expect(payload.map((c:any)=>c.id)).toEqual([notice.id]);
      return {data:{verdicts:[{id:notice.id,verdict:"states",proof:[fact(notice,"recorded_fact")]}]}};
    }
    if(call.schemaName==="property_completion"){
      expect(payload.cases.map((c:any)=>c.id)).toEqual([notice.id]);
      return {data:{findings:[{id:notice.id,siteState:"not_supplied",siteProof:null,decisionState:"not_claimed",classification:"not_claimed",events:[],unsupportedActions:[]}]}};
    }
    throw new Error("unexpected call");
  });
  const incomplete=vi.fn();
  const {value,trace}=await withReviewTrace(()=>checkCitations([notice,sale],undefined,incomplete));
  expect(Object.fromEntries(value)).toEqual({"item-285":"states",sale:"does_not_state"});
  expect(classifications).toBe(2);
  expect(incomplete).not.toHaveBeenCalled();
  expect(trace.events.find(e=>e.stage==="citation_entailment")?.detail).toMatchObject([
    {id:notice.id,verdict:"states"},{id:sale.id,reason:"no_implementation_source",verdict:"does_not_state"},
  ]);
});

it("repairs missing vote result for the Orange Blossom approval clause, not a different vote",async()=>{
  const words="That Council: 1. Approve the Encroachment Agreement substantially in the form attached, subject to minor amendments that do not affect the substantive terms of the agreement and authorize the Mayor and CAO to execute the Encroachment Agreement; and 2. Direct staff to prepare a policy with regard to encroachment agreements onto City owned property.";
  const q=question("matter-1436-badge","Approved",8121,words,"ITEM 5369 (2021-06-07): Encroachment Agreement");
  let attempts=0;
  reviewers([q],c=>[fact(c,"vote_outcome","Approved",++attempts===1?"Approve the Encroachment Agreement substantially in the form attached":"RESULT: CARRIED")]);
  const incomplete=vi.fn();
  const {value,trace}=await withReviewTrace(()=>checkCitations([q],undefined,incomplete));
  expect(value.get(q.id)).toBe("states");
  expect(incomplete).not.toHaveBeenCalled();
  expect(trace.events.filter(e=>e.stage==="citation_attempt").map(e=>e.detail)).toMatchObject([
    {rawVerdict:"states",reason:"literal_result",verdict:"malformed"},
    {rawVerdict:"states",verdict:"states"},
  ]);
  const wrong={...question("wrong","Passed · Council approved a permit",8121,words,"ITEM 5369 (2021-06-07): Encroachment Agreement"),
    timeline:{badge:"Passed",narrative:"Council approved a permit"},decision:{ref:"motion:333",words,result:"CARRIED"}};
  reviewers([wrong],c=>[fact(c,"vote_outcome","Passed","RESULT: CARRIED"),fact(c,"other_decision",c.timeline!.narrative,words)]);
  expect((await checkCitations([wrong])).get(wrong.id)).toBe("does_not_state");
});

it("accepts full and partial agreement dates from the dated motion and refuses wrong dates even if the proof omits them",async()=>{
  const words="That Council direct staff to enter into an Encroachment Agreement on 2868 Orange Blossom with Allen Sturgeon and register the agreement with the Land Title Office for five years.";
  const title="ITEM 12304 (2014-03-17): Encroachment agreement";
  const make=(id:string,when:string)=>question(id,"Council approved a five-year agreement "+when+".",9584,words,title);
  const cases=[
    make("year","in 2014"),make("month","in March 2014"),make("partial","on March 17"),make("numeric","on 3/17/2014"),make("full","on March 17, 2014"),
    make("wrong-year","in 2015"),make("wrong-month","in February 2014"),make("wrong-day","on March 18, 2014"),make("wrong-day-first","on 18 March 2014"),
    make("missing-wrong","on March 20, 2014"),make("missing-right","in 2014"),
  ];
  reviewers(cases,c=>[
    fact(c,"other_decision","Council approved a five-year agreement",words),
    ...(!c.id.startsWith("missing")?[fact(c,"recorded_fact",c.claim.split("agreement ")[1]!,title.split(":")[0])]:[]),
  ]);
  const {value,trace}=await withReviewTrace(()=>checkCitations(cases));
  expect(Object.fromEntries(value)).toEqual(Object.fromEntries(cases.map(c=>[c.id,c.id.startsWith("wrong")||c.id==="missing-wrong"?"does_not_state":"states"])));
  expect(trace.events.find(e=>e.stage==="citation_entailment")?.detail).toEqual(expect.arrayContaining([
    expect.objectContaining({id:"missing-wrong",verdict:"does_not_state",reason:"record_date_mismatch"}),
  ]));
});

it("accepts whitespace variation in printed carried results but not an Approved signature on a staff recommendation",async()=>{
  const {markPassages,citedPassages}=await import("../../app/services/property-passages.server");
  const {decisionBlocks}=await import("../../app/services/record-decisions.server");
  const title="SECTION 412 (2021-10-18): Unattached minutes of Council";
  const words="That Council issue the permit.";
  for(const result of ["CARRIED  UNANIMOUSLY","CARRIED\tUNANIMOUSLY"]){
    const raw="MOVED BY: Alice\nSECONDED: Bob\n\n"+words+"\n\n"+result+".";
    expect(decisionBlocks(raw,"property")[0]?.result).toBe("CARRIED UNANIMOUSLY");
    const own=new Map();
    markPassages(own,"section:412",title,raw.replace(/\s+/g," "),[],10,raw);
    const q={...question(result,"The permit was issued."),parts:citedPassages(new Map([["test",own]]),"test",["section:412/1"])};
    reviewers([q],c=>[fact(c,"other_decision",q.claim,words)]);
    expect((await checkCitations([q])).get(q.id)).toBe("states");
  }
  const signature="RECOMMENDATION: "+words+"\n\nDirector of Planning\n\nApproved\n\nCAO";
  expect(decisionBlocks(signature,"property")).toEqual([]);
  const own=new Map();
  markPassages(own,"section:412",title,signature.replace(/\s+/g," "),[],10,signature);
  const q={...question("staff","The permit was issued."),parts:citedPassages(new Map([["test",own]]),"test",["section:412/1"])};
  reviewers([q],c=>[fact(c,"issued",q.claim,words)]);
  expect((await checkCitations([q])).get(q.id)).toBe("does_not_state");
});

it("independently rechecks the ambiguous range rather than treating a neighboring parcel as part of the campus",async()=>{
  const raw="Staff report on the campus development agreement, Bylaw No. 2120. Earlier description: 2734–2746 Claude Road. The lots included in the application are 2734, 2738, 2742 and 2746 Claude Road.";
  const title="SECTION 19425 (2021-09-06): Unattached notice for the campus development";
  const passage={ref:"section:19425",selector:"section:19425/1",heading:title,quote:raw,record:title+"\n"+raw};
  const make=(id:string,address:string)=>({...question(id,"The notice lists the campus agreement."),propertyAddress:address,parts:[passage]});
  const cases=[make("neighbor","2739 Claude Road"),make("listed","2738 Claude Road")];
  reviewers(cases,c=>[fact(c,"recorded_fact",c.claim,raw)]);
  const primary=json.getMockImplementation()!;
  json.mockImplementation(async call=>{
    const payload=JSON.parse(call.prompt.split("CASES\n")[1]);
    if(call.schemaName==="property_site_audit"){
      expect(payload.cases.map((c:any)=>c.id)).toEqual(["neighbor"]);
      expect(call.prompt).toContain("does NOT establish that civic 105");
      return {data:{findings:[{id:"neighbor",siteState:"other_site",siteProof:null}]}};
    }
    const reply=await primary(call);
    if(call.schemaName==="property_completion"){
      for(const f of reply.data.findings){
        const c=payload.cases.find((c:any)=>c.id===f.id);
        f.siteProof={source:c.sources[0],quote:f.id==="neighbor"?"2734–2746 Claude Road":"2734, 2738, 2742 and 2746 Claude Road",
          basis:f.id==="neighbor"?"explicit_scope":"explicit_address",explanation:"The report identifies the site."};
      }
    }
    return reply;
  });
  const incomplete=vi.fn();
  const {value,trace}=await withReviewTrace(()=>checkCitations(cases,undefined,incomplete));
  expect(Object.fromEntries(value)).toEqual({neighbor:"does_not_state",listed:"states"});
  expect(incomplete).not.toHaveBeenCalled();
  expect(trace.events.find(e=>e.stage==="property_site_finding")?.detail).toMatchObject({id:"neighbor",siteState:"other_site",verdict:"does_not_state"});
});

it("supplies an exact same-number site candidate for a bare vote but never substitutes the neighboring application's words",async()=>{
  const {markPassages,citedPassages}=await import("../../app/services/property-passages.server");
  const map=new Map();
  const body="That Council adopt Bylaw No. 1891.";
  markPassages(map,"motion:5101","ITEM 5101 (2020-06-29): Bylaw No. 1891",body+" | RESULT: CARRIED",[],10);
  markPassages(map,"section:100","SECTION 100 (2020-06-08): Staff report","Bylaw No. 1891 closes a strip adjoining 2895 West Shore Parkway.",[],9);
  markPassages(map,"section:200","SECTION 200 (2020-06-08): Staff report","Bylaw No. 1895 closes a strip adjoining 2895 West Shore Parkway.",[],9);
  const address="2895 West Shore Parkway";
  const parts=citedPassages(new Map([["case",map]]),"case",["motion:5101"],undefined,address);
  expect(parts[0].siteIdentity).toEqual([expect.objectContaining({selector:"section:100/1",passage:"Bylaw No. 1891 closes a strip adjoining 2895 West Shore Parkway."})]);
  const q={...question("bare","Council adopted Bylaw 1891."),propertyAddress:address,parts};
  reviewers([q],c=>[{...fact(c,"adopted",c.claim,body),instrument:"Bylaw 1891"}]);
  const primary=json.getMockImplementation()!;
  json.mockImplementation(async call=>{
    const result=await primary(call);
    if(call.schemaName==="property_completion"){
      const payload=JSON.parse(call.prompt.split("CASES\n")[1]);
      const first=payload.sources[0];
      expect(first.siteIdentity).toHaveLength(1);
      result.data.findings[0].siteProof={source:first.id,quote:first.siteIdentity[0].passage,basis:"same_file",explanation:"The same road closure bylaw explicitly names this location."};
    }
    return result;
  });
  expect((await checkCitations([q])).get(q.id)).toBe("states");
  // A fabricated or cross-case identity quote must instead request
  // repair and remain unverified when that repair fails.
  json.mockImplementation(async call=>{
    const result=await primary(call);
    if(call.schemaName==="property_completion")result.data.findings[0].siteProof={source:"e99",quote:"Bylaw No. 1895",basis:"same_file",explanation:"Invented identity"};
    return result;
  });
  const incomplete=vi.fn();
  expect((await checkCitations([q],undefined,incomplete)).get(q.id)).toBe("does_not_state");
  expect(incomplete).toHaveBeenCalledWith(q.id);
});

it("reclassifies a prose notice scope slip and refuses a signed agreement disguised as a mere authorization",async()=>{
  const notice=question("report","Notices for the permit applications were listed.");
  notice.parts=[{ref:"section:411",selector:"section:411/1",heading:"SECTION 411 (2015-01-19): Agenda",
    quote:"The following notices for permit applications were listed on the agenda.",record:"SECTION 411 (2015-01-19): Agenda\nThe following notices for permit applications were listed on the agenda."}];
  const signed=question("signed","The agreement was signed and registered.",412,"That Council authorize the Mayor to sign and register the agreement.");
  const cases=[notice,signed];
  let scopes=0;
  json.mockReset().mockImplementation(async call=>{
    const payload=JSON.parse(call.prompt.split("CASES\n")[1]);
    if(call.schemaName==="property_action_scope"){
      scopes++;
      return {data:{claims:payload.map((c:any)=>({
        id:c.id,dates:fixtureDates(c.claim),actions:c.id===notice.id&&scopes===2?[]:[{fact:c.claim,kind:c.id===notice.id||scopes===2?"implementation":"formal_action"}],
      }))}};
    }
    if(call.schemaName==="citation_entailment")return {data:{verdicts:payload.map((c:any)=>({
      id:c.id,verdict:"states",proof:[fact(cases.find(q=>q.id===c.id)!,c.id===notice.id?"recorded_fact":"direction")],
    }))}};
    if(call.schemaName==="property_completion")return {data:{findings:payload.cases.map((c:any)=>({
      id:c.id,siteState:"not_supplied",siteProof:null,decisionState:c.id===notice.id?"not_claimed":"established",
      classification:c.id===notice.id?"not_claimed":"completed_events",unsupportedActions:[],
      events:c.id===notice.id?[]:[{fact:signed.claim,state:"authorized",source:c.sources[0],
        quote:payload.sources.find((p:any)=>p.id===c.sources[0]).passage}],
    }))}};
    throw new Error("unexpected call");
  });
  expect(Object.fromEntries(await checkCitations(cases))).toEqual({report:"states",signed:"only_proposes"});
  expect(scopes).toBe(2);
});

it("accepts the carried Setchfield operative suffix with its own literal result, but repairs a suffix alone",async()=>{
  const q=question("matter-2285-badge","Approved",5091,vote5091,"ITEM 9191 (2015-01-19): Sanitary connection");
  const suffix=vote5091.slice(vote5091.indexOf("Permit and require"));
  reviewers([q],c=>[fact(c,"vote_outcome","Approved",suffix+" | RESULT: CARRIED")]);
  expect((await checkCitations([q])).get(q.id)).toBe("states");
  let attempts=0;
  reviewers([q],c=>[fact(c,"vote_outcome","Approved",++attempts===1?suffix:"RESULT: CARRIED")]);
  expect((await checkCitations([q])).get(q.id)).toBe("states");
  expect(attempts).toBe(2);
});

it("does not turn ordinary modal may, an address or a contextual year into a phantom vote date",async()=>{
  const phrases=[
    "Council agreed that up to 12 may be rental units.",
    "Phase 2 may follow.",
    "Council agreed that as many as 40 may be built later.",
    "Council approved work on the lane running from 2010 Hoylake Avenue.",
    "Council discussed the development after 1996 zoning rules were relaxed.",
  ];
  const cases=phrases.map((claim,i)=>question("prose-"+i,claim,5100+i,claim,"ITEM 11255 (2015-05-19): Planning"));
  reviewers(cases,q=>[fact(q,"other_decision",q.claim,q.claim)]);
  const mock=json.getMockImplementation()!;
  json.mockImplementation(async call=>{
    const result=await mock(call);
    if(call.schemaName==="property_action_scope")for(const q of result.data.claims)q.dates=[];
    return result;
  });
  const incomplete=vi.fn();
  expect([...await checkCitations(cases,undefined,incomplete)].map(([,v])=>v)).toEqual(cases.map(()=>"states"));
  expect(incomplete).not.toHaveBeenCalled();
});

it("uses explicit event month/day and its source year without assigning the later meeting's day to a completed sale",async()=>{
  const record="Staff confirmed that the sale closed on June 29.";
  const title="SECTION 5001 (2020-07-06): Minutes";
  const part={ref:"section:5001",selector:"section:5001/1",heading:title,quote:record,record:title+"\n"+record};
  const cases=[
    {id:"full",claim:"The sale closed on June 29, 2020.",span:"June 29, 2020"},
    {id:"year",claim:"The sale closed in 2020.",span:"2020"},
    {id:"wrong",claim:"The sale closed on July 6, 2020.",span:"July 6, 2020"},
  ].map(c=>({...c,property:true,quote:null,record:"",subject:c.claim,parts:[part],relation:"supports" as const}));
  json.mockReset().mockImplementation(async call=>{
    const data=JSON.parse(call.prompt.split("CASES\n")[1]);
    if(call.schemaName==="property_action_scope")return {data:{claims:data.map((c:any)=>{
      const fixture=cases.find(q=>q.id===c.id)!;
      return {id:c.id,actions:[{fact:"The sale closed",kind:"implementation"}],dates:[
        {span:fixture.span,event:"The sale closed",kind:"reported_event"}
      ]};
    })}};
    if(call.schemaName==="citation_entailment")return {data:{verdicts:data.map((c:any)=>({id:c.id,verdict:"states",proof:[
      {fact:c.claim,selector:part.selector,quote:record,effect:"completed_event",instrument:null,readings:[]},
    ]}))}};
    if(call.schemaName==="property_completion")return {data:{findings:data.cases.map((c:any)=>({
      id:c.id,siteState:"not_supplied",siteProof:null,decisionState:"not_claimed",classification:"completed_events",unsupportedActions:[],
      events:[{fact:"The sale closed",state:"completed",source:c.sources[0],quote:record}],
    }))}};
    throw new Error("unexpected call");
  });
  const incomplete=vi.fn();
  expect(Object.fromEntries(await checkCitations(cases,undefined,incomplete))).toEqual({full:"states",year:"states",wrong:"does_not_state"});
  expect(incomplete.mock.calls.map(([id])=>id)).toEqual(["wrong"]);
});

it("ties the date heading to the specific dated action, not a first reading proved on the same topic",async()=>{
  const adoptionHeading="ITEM 11827 (2011-10-03): BYLAW NO. 1891 (ADOPTION)";
  const firstHeading="ITEM 11828 (2011-09-06): BYLAW NO. 1891 (FIRST READING)";
  const adopt="That Council adopt Bylaw No. 1891.";
  const reading="That Council give Bylaw No. 1891 first reading.";
  const source=(ref:string,heading:string,words:string)=>({ref,heading,quote:words+" | RESULT: CARRIED",record:heading+"\n"+words+" | RESULT: CARRIED"});
  const parts=[source("motion:adopt",adoptionHeading,adopt),source("motion:first",firstHeading,reading)];
  const actual="Council adopted Bylaw 1891";
  const irrelevant="Council gave the bylaw first reading";
  const cases=[
    {id:"correct",claim:actual+" on October 3, 2011. "+irrelevant+".",span:"October 3, 2011",dateRef:parts[0]},
    {id:"neighbor",claim:actual+" on September 6, 2011. "+irrelevant+".",span:"September 6, 2011",dateRef:parts[1]},
  ].map(c=>({...c,property:true,quote:null,record:"",parts,relation:"supports" as const}));
  // The mock is deliberately overoptimistic semantically: proof of the
  // first reading plus its date must never supply the adoption's date.
  reviewers(cases,(c)=>{
    const fixture=cases.find(x=>x.id===c.id)!;
    return [
      {...fact(c,"adopted",actual,adopt),instrument:"Bylaw 1891",selector:parts[0].ref},
      {...fact(c,"reading",irrelevant,reading),instrument:"Bylaw 1891",selector:parts[1].ref,readings:["first"]},
      {...fact(c,"recorded_fact",fixture.span,fixture.dateRef.heading),selector:fixture.dateRef.ref},
    ];
  });
  const mock=json.getMockImplementation()!;
  json.mockImplementation(async call=>{
    const result=await mock(call);
    if(call.schemaName==="property_action_scope")for(const entry of result.data.claims){
      const c=cases.find(q=>q.id===entry.id)!;
      entry.dates=[{span:c.span,event:actual,kind:"meeting_action"}];
    }
    return result;
  });
  expect(Object.fromEntries(await checkCitations(cases))).toEqual({correct:"states",neighbor:"does_not_state"});
});

it("asks for the second dated event, not a comparison of the notice date to the approval date",async()=>{
  const approval="Council approved the variance";
  const notice="notice was mailed";
  const q=question("two-dates",approval+" on May 19, 2015, after "+notice+" on May 4.",6419,vote6419,"ITEM 11255 (2015-05-19): Development Variance Permit");
  const heading="SECTION 11012 (2015-05-11): Staff report";
  const noticeWords="The notice was mailed on May 4.";
  q.parts!.push({ref:"section:11012",selector:"section:11012/1",heading,quote:noticeWords,record:heading+"\n"+noticeWords});
  let tries=0;
  reviewers([q],c=>[
    fact(c,"issued",approval,vote6419),
    ...(++tries>1?[{...fact(c,"recorded_fact",notice,noticeWords),selector:"section:11012/1"}]:[]),
  ]);
  const mock=json.getMockImplementation()!;
  json.mockImplementation(async call=>{
    const result=await mock(call);
    if(call.schemaName==="property_action_scope")result.data.claims[0].dates=[
      {span:"May 19, 2015",event:approval,kind:"meeting_action"},
      {span:"May 4",event:notice,kind:"reported_event"},
    ];
    return result;
  });
  const incomplete=vi.fn();
  const {value,trace}=await withReviewTrace(()=>checkCitations([q],undefined,incomplete));
  expect(value.get(q.id)).toBe("states");
  expect(tries).toBe(2);
  expect(incomplete).not.toHaveBeenCalled();
  expect(trace.events.filter(e=>e.stage==="citation_attempt").map(e=>e.detail)).toMatchObject([
    {rawVerdict:"states",reason:"missing_date",verdict:"malformed"},
    {rawVerdict:"states",verdict:"states"},
  ]);
});

it("does not silently discard a complete calendar token even if the initial claim scope forgets it",async()=>{
  const q=question("omitted","Council approved the variance on May 4, 2015.",6419,vote6419,"ITEM 11255 (2015-05-19): Development Variance Permit");
  let calls=0;
  reviewers([q],c=>[fact(c,"issued","Council approved the variance",vote6419)]);
  const mock=json.getMockImplementation()!;
  json.mockImplementation(async call=>{
    const result=await mock(call);
    if(call.schemaName==="property_action_scope"){
      calls++;
      result.data.claims[0].dates=calls===1?[]:[{span:"May 4, 2015",event:"Council approved the variance",kind:"meeting_action"}];
    }
    return result;
  });
  const {value,trace}=await withReviewTrace(()=>checkCitations([q]));
  expect(calls).toBe(2);
  expect(value.get(q.id)).toBe("does_not_state");
  expect(trace.events.find(e=>e.stage==="citation_entailment")?.detail).toMatchObject([{id:q.id,reason:"record_date_mismatch"}]);
});

it("lets the independent claim reader distinguish a leading year from a date-shaped contextual label",async()=>{
  const words="That Council issue the permit and receive the document titled '2016-03-17 application history'.";
  const title="ITEM 11255 (2015-05-19): Development Variance Permit";
  const cases=[
    question("leading-year","2016: Council issued the permit.",6419,words,title),
    question("context-title","Council received the document titled 2016-03-17 application history.",6419,words,title),
  ];
  reviewers(cases,q=>[fact(q,"other_decision",q.claim,words)]);
  const mock=json.getMockImplementation()!;
  json.mockImplementation(async call=>{
    const reply=await mock(call);
    if(call.schemaName==="property_action_scope")for(const q of reply.data.claims)q.dates=q.id==="leading-year"?
      [{span:"2016",event:"Council issued the permit",kind:"meeting_action"}]:
      [{span:"2016-03-17",event:null,kind:"context_only"}];
    return reply;
  });
  expect(Object.fromEntries(await checkCitations(cases))).toEqual({"leading-year":"does_not_state","context-title":"states"});
});

it("dates the hearing or notice at its own meeting without asking it to have a carried vote",async()=>{
  const cases=[
    {id:"hearing",claim:"A public hearing on the rezoning was held on June 3, 2019.",event:"A public hearing on the rezoning was held",span:"June 3, 2019",heading:"SECTION 200 (2019-06-03): Regular Council minutes",words:"The Chair opened the public hearing on the proposed rezoning.",basis:"meeting_record"},
    {id:"notice",claim:"A notice of intent for the variance was listed on the March 4, 2019 agenda.",event:"A notice of intent for the variance was listed",span:"March 4, 2019",heading:"SECTION 201 (2019-03-04): Agenda",words:"Notice of Intent to consider the development variance permit.",basis:"meeting_record"},
    {id:"notice-wrong",claim:"A notice of intent for the variance was listed on the March 5, 2019 agenda.",event:"A notice of intent for the variance was listed",span:"March 5, 2019",heading:"SECTION 201 (2019-03-04): Agenda",words:"Notice of Intent to consider the development variance permit.",basis:"meeting_record"},
    {id:"hearing-reported",claim:"A public hearing on the rezoning was held on June 3, 2019.",event:"A public hearing on the rezoning was held",span:"June 3, 2019",heading:"SECTION 202 (2019-06-10): Minutes",words:"The rezoning's public hearing was held June 3, 2019.",basis:"reported_date"},
    {id:"hearing-heading-only",claim:"A public hearing on the rezoning was held on June 3, 2019.",event:"A public hearing on the rezoning was held",span:"June 3, 2019",heading:"SECTION 200 (2019-06-03): Regular Council minutes",words:"The Chair opened the public hearing on the proposed rezoning.",basis:"meeting_record"},
  ].map(c=>({...c,property:true,record:"",quote:null,relation:"supports" as const,
    parts:[{ref:"section:200",heading:c.heading,quote:c.words,record:c.heading+"\n"+c.words}]}));
  reviewers(cases,c=>[fact(c,"recorded_fact",c.claim,c.id.endsWith("heading-only")?c.parts![0].heading:c.parts![0].quote)],()=>"not_claimed");
  const mock=json.getMockImplementation()!;
  json.mockImplementation(async call=>{
    const result=await mock(call);
    if(call.schemaName==="property_action_scope")for(const entry of result.data.claims){
      const c=cases.find(q=>q.id===entry.id)!;
      entry.actions=[];
      // The ordinary hearing may have been described as reported_event by
      // the claim-only reader; an evidence judge can establish it occurred
      // at the selected meeting, rather than a separate earlier date.
      entry.dates=[{span:c.span,event:c.event,kind:"reported_event"}];
    }
    if(call.schemaName==="citation_entailment"){
      const payload=JSON.parse(call.prompt.split("CASES\n")[1]);
      for(const v of result.data.verdicts){
        const c=cases.find(q=>q.id===v.id)!;
        expect(payload.find((x:any)=>x.id===v.id).dateBindings).toEqual([{id:"date-1",kind:"reported_event",event:c.event,span:c.span}]);
        v.dateProofs=[{bindingId:"date-1",proofIndex:0,basis:c.basis,
          dateQuote:c.basis==="meeting_record"?c.heading.match(/\d{4}-\d{2}-\d{2}/)![0]:c.words}];
      }
    }
    return result;
  });
  const incomplete=vi.fn();
  const {value,trace}=await withReviewTrace(()=>checkCitations(cases,undefined,incomplete));
  expect(Object.fromEntries(value)).toEqual({hearing:"states",notice:"states","notice-wrong":"does_not_state",
    "hearing-reported":"states","hearing-heading-only":"does_not_state"});
  expect(incomplete.mock.calls).toEqual([["hearing-heading-only"]]);
  expect(trace.events.find(e=>e.stage==="citation_entailment")?.detail).toEqual(expect.arrayContaining([
    expect.objectContaining({id:"notice-wrong",reason:"record_date_mismatch"}),
  ]));
});

it("binds non-contained event/fact wording by explicit date ID, and asks for repair of an omitted binding",async()=>{
  const title="ITEM 11255 (2015-05-19): Development Variance Permit";
  const q=question("non-contained-date","Council issued the setback variance permit on May 19, 2015.",6419,vote6419,title);
  const event="Council issued the setback variance permit";
  const factWords="issued the setback variance permit on May 19, 2015";
  reviewers([q],c=>[fact(c,"issued",factWords,vote6419)]);
  const mock=json.getMockImplementation()!;
  let reads=0;
  json.mockImplementation(async call=>{
    const result=await mock(call);
    if(call.schemaName==="property_action_scope")result.data.claims[0].dates=[{span:"May 19, 2015",event,kind:"meeting_action"}];
    if(call.schemaName==="citation_entailment"){
      const [c]=JSON.parse(call.prompt.split("CASES\n")[1]);
      expect(c.dateBindings).toEqual([{id:"date-1",span:"May 19, 2015",event,kind:"meeting_action"}]);
      if(++reads>1)expect(c.repair).toContain("proofIndex");
      result.data.verdicts[0].dateProofs=reads===1?[]:[{bindingId:"date-1",proofIndex:0,basis:"meeting_record",dateQuote:"2015-05-19"}];
    }
    return result;
  });
  const incomplete=vi.fn();
  const {value,trace}=await withReviewTrace(()=>checkCitations([q],undefined,incomplete));
  expect(value.get(q.id)).toBe("states");
  expect(reads).toBe(2);
  expect(incomplete).not.toHaveBeenCalled();
  expect(trace.events.filter(e=>e.stage==="citation_attempt").map(e=>e.detail)).toMatchObject([
    {rawVerdict:"states",reason:"missing_date",verdict:"malformed"},{rawVerdict:"states",verdict:"states"},
  ]);
});

it("does not give a later report's meeting date to actual completion and handles reported event years across New Year",async()=>{
  const rows=[
    {id:"later-heading",when:"January 13, 2020",words:"Staff confirmed that the land sale had closed.",basis:"meeting_record",dateQuote:"2020-01-13"},
    {id:"actual-prior",when:"December 18, 2019",words:"Staff confirmed the sale closed on December 18.",basis:"reported_date",dateQuote:"Staff confirmed the sale closed on December 18."},
    {id:"wrong-future-year",when:"June 29, 2020",words:"Staff confirmed the sale closed on June 29.",basis:"reported_date",dateQuote:"Staff confirmed the sale closed on June 29."},
    {id:"undated-year",when:"2020",words:"Staff confirmed the sale closed.",basis:"reported_date",dateQuote:"Staff confirmed the sale closed."},
  ];
  const title="SECTION 5001 (2020-01-13): Minutes";
  const cases=rows.map(r=>({...r,claim:"The sale closed on "+r.when+".",property:true,record:"",quote:null,
    relation:"supports" as const,parts:[{ref:"section:5001",heading:title,quote:r.words,record:title+"\n"+r.words}]}));
  reviewers(cases,c=>[fact(c,"completed_event",c.claim,c.parts![0].quote)],()=>"not_claimed");
  const mock=json.getMockImplementation()!;
  json.mockImplementation(async call=>{
    const result=await mock(call);
    if(call.schemaName==="property_action_scope")for(const e of result.data.claims){
      const r=rows.find(r=>r.id===e.id)!;
      e.actions=[{fact:"The sale closed",kind:"implementation"}];
      e.dates=[{span:r.when,event:"The sale closed",kind:"reported_event"}];
    }
    if(call.schemaName==="citation_entailment")for(const e of result.data.verdicts){
      const r=rows.find(r=>r.id===e.id)!;
      e.dateProofs=[{bindingId:"date-1",proofIndex:0,basis:r.basis,dateQuote:r.dateQuote}];
    }
    if(call.schemaName==="property_completion"){
      const payload=JSON.parse(call.prompt.split("CASES\n")[1]);
      for(const e of result.data.findings){
        const r=rows.find(r=>r.id===e.id)!;
        e.classification="completed_events";
        e.events=[{fact:"The sale closed",state:"completed",source:payload.cases.find((c:any)=>c.id===e.id).sources[0],quote:r.words}];
      }
    }
    return result;
  });
  expect(Object.fromEntries(await checkCitations(cases))).toEqual({
    "later-heading":"does_not_state","actual-prior":"states","wrong-future-year":"does_not_state","undated-year":"does_not_state"
  });
});

it("keeps the Lobo Vale direction on the exact local DVP heading, not a neighbouring heading or a different permit",async()=>{
  const {markPassages,citedPassages}=await import("../../app/services/property-passages.server");
  const header="SECTION 41672 (2013-11-18): Unattached minutes of Regular Council (may concern other items)";
  // Short real operative excerpt and exact identifying heading.
  const localTitle="#### 3. Application for Development Variance Permit to reduce the minimum required lot width and side yard setbacks for eight lots within Phases 2 and 3 at 3467 Happy Valley Rd and 941 Flatman Ave (Katie's Pond) (File No. DVP13-0020)";
  const words="That Council: 1. Direct staff to proceed with consideration of the following variances for 3467 Happy Valley Rd and 941 Flatman Ave: a) That Section 6.107.02(l)(b) of Zoning Bylaw No. 300 be varied to reduce the minimum lot width.";
  const other="#### 2. Development Variance Permit DVP13-0019 — other land\n\nThat Council direct staff to give notice.\n\n**Carried.**\n\n";
  const source=(title:string,vote:string)=>{
    const raw=other+title+"\n\n**Moved by:** Councillor A\n**Seconded:** Councillor B\n\n"+vote+"\n\n**Carried.**";
    const own=new Map();
    markPassages(own,"section:41672",header,raw.replace(/\s+/g," "),[],670,raw);
    return citedPassages(new Map([["test",own]]),"test",["section:41672/2"]);
  };
  const cases=[
    {id:"local-number",title:localTitle,body:words,instrument:"DVP13-0020"},
    {id:"neighbor-number",title:localTitle,body:words,instrument:"DVP13-0019"},
    {id:"wrong-title",title:localTitle.replace("DVP13-0020","DVP13-0021"),body:words,instrument:"DVP13-0020"},
    {id:"wrong-body",title:localTitle,body:words.replace("following variances","variance DVP13-0021"),instrument:"DVP13-0020"},
    {id:"ambiguous-title",title:localTitle+" and DVP13-0021",body:words,instrument:"DVP13-0020"},
    {id:"parent-bylaw",title:localTitle,body:words,instrument:"Bylaw 300"},
    {id:"wrong-stage",title:localTitle,body:words,instrument:"DVP13-0020"},
  ].map(c=>({...c,claim:c.id==="wrong-stage"?"Council issued the variance permit.":"Council directed staff to consider the lot-width and setback variance.",property:true,quote:null,record:"",parts:source(c.title,c.body),
    relation:"supports" as const}));
  reviewers(cases,c=>{
    const fixture=cases.find(q=>q.id===c.id)!;
    return [{...fact(c,c.id==="wrong-stage"?"issued":"direction",c.claim,fixture.body),instrument:fixture.instrument}];
  },id=>id==="wrong-stage"?"only_proposed":"established");
  expect(Object.fromEntries(await checkCitations(cases))).toEqual({
    "local-number":"states","neighbor-number":"does_not_state","wrong-title":"does_not_state",
    "wrong-body":"does_not_state","ambiguous-title":"does_not_state","parent-bylaw":"states","wrong-stage":"only_proposes",
  });
});

it("separately checks agreement approval and an alleged policy approval, not simply that the motion carried",async()=>{
  const words="That Council: 1. Approve the Encroachment Agreement substantially in the form attached, subject to minor amendments that do not affect the substantive terms of the agreement and authorize the Mayor and CAO to execute the Encroachment Agreement; and 2. Direct staff to prepare a policy with regard to encroachment agreements onto City owned property.";
  const title="ITEM 5369 (2021-06-07): Encroachment Agreement";
  const first="approved an encroachment agreement";
  const cases=[
    question("overclaim","Council "+first+" and a new policy.",8121,words,title),
    question("true-direction","Council "+first+" and directed staff to prepare a policy.",8121,words,title),
    question("missing-second","Council "+first+" and directed staff to prepare a policy.",8121,words,title),
  ];
  reviewers(cases,c=>[fact(c,"other_decision",c.claim,words)]);
  const mock=json.getMockImplementation()!;
  let missingChecks=0;
  json.mockImplementation(async call=>{
    const result=await mock(call);
    if(call.schemaName==="property_action_scope")for(const entry of result.data.claims)entry.actions=[
      {fact:first,kind:"formal_action"},{fact:entry.id==="overclaim"?"a new policy":"directed staff to prepare a policy",kind:"formal_action"},
    ];
    if(call.schemaName==="property_completion"){
      const input=JSON.parse(call.prompt.split("CASES\n")[1]);
      for(const f of result.data.findings){
        const c=input.cases.find((c:any)=>c.id===f.id);
        expect(c.actionBindings).toHaveLength(2);
        f.actionChecks=[
          {actionId:"action-1",state:"established",source:c.sources[0],quote:"Approve the Encroachment Agreement substantially in the form attached",explanation:"The agreement itself is approved."},
          ...(f.id==="missing-second"&&++missingChecks===1?[]:[{actionId:"action-2",state:f.id==="overclaim"?"only_proposed":"established",source:c.sources[0],
            quote:"Direct staff to prepare a policy",explanation:"The policy was to be prepared, not approved."}]),
        ];
      }
    }
    return result;
  });
  const incomplete=vi.fn();
  const {value,trace}=await withReviewTrace(()=>checkCitations(cases,undefined,incomplete));
  expect(Object.fromEntries(value)).toEqual({overclaim:"only_proposes","true-direction":"states","missing-second":"states"});
  expect(missingChecks).toBe(2);
  expect(incomplete).not.toHaveBeenCalled();
  expect(trace.events.find(e=>e.stage==="citation_entailment")?.detail).toEqual(expect.arrayContaining([
    expect.objectContaining({id:"overclaim",reason:"unsupported_action",rawVerdict:"states",verdict:"only_proposes"}),
  ]));
});

it("cannot move the date of an actual vote to another date mentioned in its operative text by choosing reported_date",async()=>{
  const body="That Council adopt Bylaw No. 1891 following first reading on September 6, 2011.";
  const title="ITEM 11827 (2011-10-03): BYLAW NO. 1891 (ADOPTION)";
  const q=question("date-basis-swap","Council adopted Bylaw 1891 on September 6, 2011.",11827,body,title);
  reviewers([q],c=>[{...fact(c,"adopted","Council adopted Bylaw 1891",body),instrument:"Bylaw 1891"}]);
  const mock=json.getMockImplementation()!;
  json.mockImplementation(async call=>{
    const result=await mock(call);
    if(call.schemaName==="citation_entailment")result.data.verdicts[0].dateProofs=[
      {bindingId:"date-1",proofIndex:0,basis:"reported_date",dateQuote:body},
    ];
    return result;
  });
  const {value,trace}=await withReviewTrace(()=>checkCitations([q]));
  expect(value.get(q.id)).toBe("does_not_state");
  expect(trace.events.find(e=>e.stage==="citation_entailment")?.detail).toMatchObject([
    {id:q.id,reason:"record_date_mismatch",verdict:"does_not_state"},
  ]);
});
