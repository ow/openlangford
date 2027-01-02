import { beforeEach, expect, it, vi } from "vitest";
import { action } from "../../app/routes/api.page-review";
import { STUDIO_MODEL } from "../../app/services/ai/providers/studio.server";

const { enqueue, lead, fix } = vi.hoisted(() => ({ enqueue: vi.fn(), lead: vi.fn(), fix: vi.fn() }));
vi.mock("../../app/lib/auth.server", async (original) => ({
  ...await original<object>(), requireModerator: async () => ({ id: "staff", staffRole: "admin" }),
}));
vi.mock("../../app/lib/supabase.server", () => ({
  getSupabaseAdminClient: () => {
    const q = { select: () => q, eq: () => q, maybeSingle: async () => ({data: {id:735}}) };
    return { from: () => q };
  },
}));
vi.mock("../../app/services/studio-check.server", () => ({ enqueueStudioCheck: enqueue, investigationState: async () => null }));
vi.mock("../../app/services/page-fix.server", () => ({ fixPage: fix }));
vi.mock("../../app/services/property-search.server", () => ({
  requestPropertyLead: lead, findPropertyMissing: async () => 0, listPropertySuggestions: async () => ({suggestions: []}),
}));
vi.mock("../../app/services/page-reviews.server", async (original) => ({
  ...await original<object>(), getPageReview: async () => null, setPageReview: async () => {},
}));
vi.mock("../../app/services/property-edit.server", () => ({ propertyEditState: async () => ({}) }));
vi.mock("../../app/services/sources.server", async (original) => ({ ...await original<object>(), sourcesFor: async () => [] }));
vi.mock("../../app/services/page-links.server", async (original) => ({ ...await original<object>(), matterForPath: async () => null }));
vi.mock("../../app/services/page-visibility.server", () => ({ isPageHidden: async () => false }));

const path = "/properties/2895-west-shore-parkway";
async function submit(intent: string) {
  const request = new Request("https://openlangford.ca/api/page-review", {
    method: "POST", body: new URLSearchParams({intent, path}),
  });
  const response = await action({request, context:{cloudflare:{env:{STAFF_GLIMMER_MODEL: STUDIO_MODEL}}}, params:{}} as Parameters<typeof action>[0]);
  return (response as any).data;
}

beforeEach(() => vi.resetAllMocks());

it("Check again enqueues the lot's lead first, then a Studio check of the canonical path", async () => {
  expect(await submit("check")).toMatchObject({ok:true, path, checkStatus:"queued"});
  expect(lead).toHaveBeenCalledWith(expect.anything(), 735, "staff");
  expect(lead).toHaveBeenCalledBefore(enqueue);
  expect(enqueue).toHaveBeenCalledWith(expect.anything(), path, "staff");
});

it("rechecks a changed property after Fix without regenerating its lead or looping on no-ops", async () => {
  fix.mockResolvedValueOnce("property_changed").mockResolvedValueOnce("nothing_new");
  expect(await submit("needs_work")).toMatchObject({ok:true, path, checkStatus:"queued"});
  expect(fix).toHaveBeenCalledBefore(enqueue);
  expect(await submit("needs_work")).not.toHaveProperty("checkStatus");
  expect(enqueue).toHaveBeenCalledExactlyOnceWith(expect.anything(), path, "staff");
  expect(lead).not.toHaveBeenCalled();
});

it("does not misreport a saved Fix as failed if requeuing fails", async () => {
  fix.mockResolvedValueOnce("property_changed");
  enqueue.mockRejectedValueOnce(new Error("cannot enqueue"));
  expect(await submit("needs_work")).toMatchObject({ok:true, checkQueueError:true, message:expect.stringContaining("Press Check again")});
});
