import { describe, expect, it } from "vitest";
import { createClient } from "@supabase/supabase-js";
import { runWithAiRequestContext } from "../../app/services/ai/usage-sink.server";
import { prefetchQueries, research } from "../../app/services/record-research.server";

it("points a disputed number at the filed meeting and reads its discussion before answering", async () => {
  const requests: URL[] = [];
  const prompts: string[] = [];
  const quote = "Just for clarification, it's 2.95%.";
  const ref = "transcript:230:2519.64";
  const db = createClient("https://test.supabase.co","key", {global:{fetch:async input=>{
    const url = new URL(String(input));
    requests.push(url);
    if (url.pathname.endsWith("/matters")) return Response.json({ id:916, municipality_id:1 });
    if (url.pathname.endsWith("/agenda_items")) return Response.json([{ id:3797, title:"Financial plan", discussion_start_time:2495, discussion_end_time:2539 }]);
    if (url.pathname.endsWith("/transcript_segments")) return Response.json([
      { meeting_id:230, start_time:2519.64, speaker_name:"Auto label", meetings:{meeting_date:"2022-04-19"}, text_content:quote },
    ]);
    throw new Error("Unexpected search");
  }}});
  const finding = { verdict:"supported", quote, ref, explanation:"Transcript clarifies the rate." };
  const answer = await runWithAiRequestContext({ staffStudio:{local:async req=>{
    prompts.push(req.prompt);
    const reply = prompts.length === 1 ? {thought:"Read the discussion.", actions:[{type:"read",ref,query:null}], finding:null}
      : {thought:"The percentage was spoken.", actions:[], finding};
    return {text:JSON.stringify(reply), inputTokens:100, outputTokens:10};
  }}},()=>research(db, "Did the speaker clarify the increase was 2.95%?", "", 2, undefined, undefined, undefined, {matterId:916,meetingIds:[158,230]}));
  expect(answer).toMatchObject({...finding,steps:2});
  expect(prompts[0]).toContain(ref);
  expect(prompts[0]).toContain("do not establish identity");
  expect(prompts[1]).toContain("Discussion of agenda item 3797: Financial plan");
  expect(prompts[1]).toContain("Auto label: "+quote);
  expect(requests).toHaveLength(4);
  expect(requests[1].searchParams.get("meeting_id")).toBe("in.(158,230)");
  expect(requests[3].searchParams.get("meeting_id")).toBe("eq.230");
});

describe("prefetchQueries", () => {
  const context = `This is the topic page /matters/x ("Development variance permit application for 3296 Jacklin Rd").\nTHE TOPIC'S SIGNED BYLAWS:\n…`;
  it("takes bylaw and file numbers, street addresses and the topic title from the question", () => {
    const q = `What was proposed at this step? The entry reads: "July 17, 2017 · Bylaw NO. 1695 "Langford Zoning Bylaw, Amendment No. 123" File No. Z16-0021 for 3296 Jacklin Rd".`;
    expect(prefetchQueries(q, context)).toEqual(["3296 Jacklin Rd", "Z16-0021", "1695", "Development variance permit application for 3296 Jacklin Rd"]);
  });
  it("finds an address with a two-word street name, and never more than four searches", () => {
    const q = `Is topic 2985 the same project? "667 Rockingham Road lot-width variance", "2543 Mill Hill Road", Bylaw No. 1200, Bylaw No. 1201, Bylaw No. 1202.`;
    const out = prefetchQueries(q, `This is the topic page /matters/b ("Building bylaw violation notice").`);
    expect(out).toHaveLength(4);
    expect(out).toContain("667 Rockingham Road");
    expect(out).toContain("2543 Mill Hill Road");
  });
  it("gives nothing for a question with no numbers, addresses or title", () => {
    expect(prefetchQueries("What happened?", "")).toEqual([]);
  });
});
