import { createClient } from "@supabase/supabase-js";
import { expect, it } from "vitest";
import { getHomeData } from "../../app/services/site";

it("counts normalized successful outcomes in the latest meeting snapshot", async () => {
  const client = createClient("https://example.supabase.co", "synthetic-key", {
    auth: { persistSession: false },
    global: {
      fetch: async (input) => {
        const { pathname, searchParams } = new URL(String(input));
        if (pathname.endsWith("/meetings") && searchParams.get("meeting_date")?.startsWith("lte.")) {
          return Response.json([{ id: 42, video_duration_seconds: 2160, has_minutes: true, has_transcript: true, summary: "Council decided several items." }]);
        }
        if (pathname.endsWith("/rpc/page_hidden")) return Response.json(false);
        if (pathname.endsWith("/motions") && searchParams.get("meeting_id") === "eq.42") {
          return Response.json([
            { id: 1, result: "PASSED", votes: [{ vote: "No" }] },
            { id: 2, result: " carried " },
            { id: 3, result: "CARRIED AS AMENDED" },
            { id: 4, result: "NOT CARRIED" },
            { id: 5, result: "TABLED" },
            { id: 6, result: "UNKNOWN" },
          ]);
        }
        return Response.json([]);
      },
    },
  });

  const home = await getHomeData(client);
  expect(home.recentMeetingStats).toMatchObject({
    totalMotions: 6,
    motionsPassed: 3,
    dividedVotes: 1,
  });
});


it("selects the newest valid public recording recap and does not use agenda text or fetch vote counts", async () => {
  const seen: string[] = [];
  const recap = {
    recordingUrl: "https://video.isilive.ca/langford/council.mp4",
    entries: [{ itemId: 300, title: "Council closed the procurement", text: "No contract was awarded.", seconds: 500 }],
    private_pipeline_field: "not public",
  };
  const client = createClient("https://example.supabase.co", "synthetic-key", {
    auth: { persistSession: false },
    global: {
      fetch: async (input, init) => {
        const { pathname, searchParams } = new URL(String(input));
        if (pathname.endsWith("/meetings") && searchParams.get("meeting_date")?.startsWith("lte.")) {
          expect(searchParams.getAll("or")).toHaveLength(2);
          expect(searchParams.get("order")).toBe("meeting_date.desc,id.desc");
          return Response.json([
            { id: 45, status: "Planned", recap: { ...recap, recordingUrl: "https://example.com/not-reviewed.mp4" } },
            { id: 44, status: "Planned", recap },
            { id: 43, status: "Planned", has_minutes: false, summary: "Agenda-only preview", recap },
            { id: 42, has_minutes: true, has_transcript: true, summary: "Older minutes" },
          ]);
        }
        if (pathname.endsWith("/rpc/page_hidden")) {
          return Response.json(JSON.parse(String(init?.body)).p_id === 44);
        }
        if (pathname.endsWith("/motions") && searchParams.has("meeting_id")) seen.push(searchParams.get("meeting_id")!);
        return Response.json([]);
      },
    },
  });

  const home = await getHomeData(client);
  expect(seen).toEqual([]);
  expect(home.recentMeeting).toMatchObject({
    id: 43, summary: null, recordingOutcomes: [{ itemId: 300, title: "Council closed the procurement", text: "No contract was awarded." }],
  });
  expect(home.recentMeeting).not.toHaveProperty("recap");
  expect(home.recentMeetingStats).toMatchObject({ totalMotions: 0, motionsPassed: 0, dividedVotes: 0 });
});

it("holds back a finished meeting's text when its highlights were written before the minutes", async () => {
  const meeting = { id: 42, has_minutes: true, has_transcript: true, summary: "- Council will consider the contract.",
    headlines: { points: [{ text: "Council will consider the contract.", headline: "Contract up for discussion" }] } };
  const home = (highlights: unknown) => getHomeData(createClient("https://example.supabase.co", "synthetic-key", {
    auth: { persistSession: false },
    global: {
      fetch: async (input) => {
        const { pathname, searchParams } = new URL(String(input));
        if (pathname.endsWith("/meetings") && searchParams.get("meeting_date")?.startsWith("lte.")) return Response.json([{ ...meeting, highlights }]);
        if (pathname.endsWith("/rpc/page_hidden")) return Response.json(false);
        return Response.json([]);
      },
    },
  }));
  const bullets = ["Council will consider the contract."];

  expect((await home({ bullets, from_minutes: false })).recentMeeting).toMatchObject({ id: 42, summary: null, highlights: null, headlines: null });
  // Written with the minutes in, or before the stamp existed: shown as before.
  expect((await home({ bullets, from_minutes: true })).recentMeeting).toMatchObject({ summary: meeting.summary, highlights: { bullets }, headlines: meeting.headlines });
  expect((await home({ bullets })).recentMeeting).toMatchObject({ summary: meeting.summary, highlights: { bullets } });
});
