/** Scripted claim-only model for existing, controlled date fixtures. This
 * is not the production date interpreter and must not be used for testing
 * ambiguous prose; those tests supply the explicit independent judgment. */
export function fixtureDates(claim:string){
  const month="(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)";
  const year="(?:19|20)\\d{2}";
  const regex=new RegExp("\\b(?:"+month+"\\s+(?:"+year+"|\\d{1,2}(?:,?\\s+"+year+")?)|\\d{1,2}\\s+"+month+"(?:\\s+"+year+")?|\\d{4}-\\d{2}-\\d{2}|\\d{1,2}/\\d{1,2}/\\d{4}|(?:in|on)\\s+"+year+")\\b","g");
  return [...claim.matchAll(regex)].map(hit=>{
    const before=claim.slice(0,hit.index).replace(/^(?:Page lead|Lead of the page):\s*/,"").replace(/\s+(?:in|on|by|at)\s*$/,"").trim();
    const after=claim.slice(hit.index+hit[0].length).trim();
    const event=before||after;
    const kind=/\b(?:closed|sale|sold|registered|conveyance|paid|deposit|received)\b/i.test(event)&&
      !/\b(?:approved|authorized|agreement to|bylaw|agreed to)\b/i.test(event)
      ? "reported_event" : "meeting_action";
    return {span:hit[0],event,kind};
  });
}

/** Adapt old scripted evidence fixtures to the explicit temporal contract.
 * This is only fixture plumbing: production models choose proof indices and
 * dates semantically. New adversarial cases supply their own dateProofs and
 * actionChecks, including intentionally malformed or negative bindings. */
export async function fixtureProofContracts(call:any, response:any){
  const result=await response;
  if(!result?.data)return result;
  if(call.schemaName==="citation_entailment"){
    const cases=JSON.parse(call.prompt.split("CASES\n")[1]);
    const norm=(s:string)=>String(s??"").toLowerCase().replace(/\s+/g," ").replace(/[‘’]/g,"'").trim().replace(/[.,;:]$/,"");
    for(const verdict of result.data.verdicts??[]){
      const c=cases.find((c:any)=>c.id===verdict.id);
      if(!c?.requireProof||verdict.dateProofs!==undefined)continue;
      verdict.dateProofs=[];
      if(verdict.verdict!=="states")continue;
      const proofs=verdict.proof??[];
      const sources=c.passages??[{selector:"quoted_record",heading:c.heading,passage:c.passage}];
      const sourceFor=(p:any)=>sources.find((s:any)=>(s.selector??s.ref)===p.selector);
      for(const binding of c.dateBindings??[]){
        const isGrounded=(p:any)=>{
          const source=sourceFor(p);
          return source&&norm(p.quote)&&norm(source.passage).includes(norm(p.quote))&&
            norm(p.fact)!==norm(c.timeline?.badge)&&norm(p.fact)!==norm(binding.span);
        };
        const event=norm(binding.event);
        let index=proofs.findIndex((p:any)=>isGrounded(p)&&(norm(p.fact).includes(event)||event.includes(norm(p.fact))));
        if(index<0){
          const candidates=proofs.flatMap((p:any,i:number)=>isGrounded(p)?[i]:[]);
          // Only use a fixture's sole grounded event if it really names
          // the date-reader phrase or was the entire displayed claim.
          if(candidates.length===1&&norm(proofs[candidates[0]].fact)===norm(c.timeline?.narrative??c.claim))index=candidates[0];
        }
        if(index<0)continue;
        const p=proofs[index],source=sourceFor(p);
        const headed=proofs.find((part:any)=>norm(part.fact).includes(norm(binding.span))&&
          norm(sourceFor(part)?.heading).includes(norm(part.quote))&&!norm(sourceFor(part)?.passage).includes(norm(part.quote)));
        const date=source?.heading?.match(/\d{4}-\d{2}-\d{2}/)?.[0];
        const meeting=binding.kind==="meeting_action"&&!!date;
        verdict.dateProofs.push({bindingId:binding.id,proofIndex:index,basis:meeting?"meeting_record":"reported_date",
          dateQuote:meeting?headed?.quote??date:p.quote});
      }
    }
  }
  if(call.schemaName==="property_completion"){
    for(const finding of result.data.findings??[])if(finding.actionChecks===undefined)finding.actionChecks=[];
  }
  return result;
}
