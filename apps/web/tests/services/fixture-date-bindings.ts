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
