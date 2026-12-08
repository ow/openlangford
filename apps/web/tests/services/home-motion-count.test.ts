import { createClient } from "@supabase/supabase-js";
import { expect, it } from "vitest";
import { getHomeData } from "../../app/services/site";

it("counts normalized successful outcomes in the latest meeting snapshot", async () => {
  const client = createClient("https://example.supabase.co", "synthetic-key", {
    auth: { persistSession: false },
    global: {
      fetch: async (input) => {
        const { pathname, searchParams } = new URL(String(input));
        if (pathname.endsWith("/meetings") && searchParams.has("has_transcript")) {
          return Response.json({ id: 42, video_duration_seconds: 2160 });
        }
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
