import { expect, it, vi } from "vitest";
import { checkCitations, type CitationQuestion } from "../../app/services/citation-gate.server";
import { withReviewTrace } from "../../app/services/review-trace.server";

const {json}=vi.hoisted(()=>({json:vi.fn()}));
vi.mock("../../app/services/ai/index.server",()=>({getAiClient:()=>({json})}));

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
  ({fact:text,selector:q.parts![0].ref,quote,effect,instrument:null as null|string,readings:[] as string[]});

function reviewers(cases:CitationQuestion[], proof:(q:CitationQuestion)=>ReturnType<typeof fact>[],
  audit:(id:string)=>string=()=>"established") {
  json.mockReset().mockImplementation(async call=>{
    const input=JSON.parse(call.prompt.split("CASES\n")[1]);
    if(call.schemaName==="property_action_scope"){
      return {data:{claims:input.map((c:any)=>({id:c.id,actions:[{fact:c.claim,kind:"formal_action"}]}))}};
    }
    if(call.schemaName==="citation_entailment")return {data:{verdicts:input.map((c:any)=>({
      id:c.id,verdict:"states",proof:proof(cases.find(q=>q.id===c.id)!),
    }))}};
    if(call.schemaName==="property_completion")return {data:{findings:input.cases.map((c:any)=>({
      id:c.id,decisionState:audit(c.id),classification:"not_claimed",events:[],unsupportedActions:[],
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
    return {data:{claims:failure==="missing"?[]:[{id:q.id,actions:[{fact:"Not on the page",kind:"formal_action"}]}]}};
  });
  const incomplete=vi.fn();
  const {trace}=await withReviewTrace(()=>checkCitations([q],undefined,incomplete));
  expect(incomplete.mock.calls).toEqual([[q.id]]);
  expect(trace.events.find(e=>e.stage==="citation_entailment")?.detail).toMatchObject([
    {id:q.id,phase:"claim_scope",rawVerdict:null,reason:failure==="timeout"?"scope_inference_failed":"missing_or_invalid_scope"},
  ]);
  expect(json.mock.calls.every(c=>c[0].schemaName==="property_action_scope")).toBe(true);
});
