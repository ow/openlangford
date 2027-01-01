import { afterEach, expect, it, vi } from "vitest";
import { action } from "../../app/routes/api.page-review";
import api from "../../app/api/admin-page-checks";
import { ApiError } from "../../app/api/lib/api-errors";
import type { PageReview } from "../../app/lib/page-review-types";

const { getPageReview, setPageReview } = vi.hoisted(() => ({ getPageReview: vi.fn(), setPageReview: vi.fn() }));
vi.mock("../../app/lib/auth.server", async (original) => ({
  ...await original<object>(), requireModerator: async () => ({ id: "staff", staffRole: "admin" }), getStaffRole: async () => "admin",
}));
vi.mock("../../app/lib/supabase.server", () => ({
  getSupabaseAdminClient: () => ({ auth: { admin: { getUserById: async () => ({ data: { user: {} } }) } } }),
}));
vi.mock("../../app/api/middleware/auth", () => ({
  apiKeyAuth: async (c: any,next: any) => { c.set("userId","staff"); await next(); },
}));
vi.mock("../../app/api/middleware/rate-limit", () => ({rateLimit: async (_c: unknown,next: any) => next()}));
vi.mock("../../app/services/staff.server", async (original) => ({
  ...await original<object>(), logStaffAction: async () => {}, requestDetail: async () => ({}),
}));
vi.mock("../../app/services/page-reviews.server", async (original) => ({
  ...await original<object>(), getPageReview, setPageReview,
}));
vi.mock("../../app/services/page-links.server", async (original) => ({
  ...await original<object>(), matterForPath: async () => null,
}));
vi.mock("../../app/services/studio-check.server", async (original) => ({
  ...await original<object>(), investigationState: async () => null,
}));
vi.mock("../../app/services/page-visibility.server", async (original) => ({
  ...await original<object>(), isPageHidden: async () => false,
}));
api.onError((error,c) => error instanceof ApiError ? c.json(error.toJSON(),error.status as 409) : c.text(error.message,500));
afterEach(()=>vi.clearAllMocks());

const at = "2027-01-01T00:00:00Z";
const row = (path:string,issue:string|null) => ({path,kind:path.split("/")[1],ai_checked_at:at,ai_page_issue:issue,ai_flags:[]}) as unknown as PageReview;
it.each([
  ["/matters/a",null,undefined,true],
  ["/matters/a","Coverage checked: available claims compared",undefined,true],
  ["/matters/a","Coverage incomplete: later outcomes not checked",undefined,true],
  ["/matters/a","Couldn’t verify this topic: no records",undefined,false],
  ["/matters/a","Couldn’t verify this topic: no records","old",false],
  ["/matters/a","Couldn’t verify this topic: no records",at,true],
  ["/meetings/a",null,undefined,true],
  ["/matters/unchecked",null,undefined,false],
  ["/meetings/unchecked",null,undefined,true],
] as const)("requires acknowledgement only for unverified Matters: %s %s",async(path,issue,ack,ok)=>{
  getPageReview.mockResolvedValue(path.endsWith("/unchecked") ? null : row(path,issue));
  const form=new URLSearchParams({intent:"reviewed",path,...(ack?{coverage_ack:ack}:{})});
  const web=await action({request:new Request("https://openlangford.ca/api/page-review",{method:"POST",body:form}),context:{},params:{}} as Parameters<typeof action>[0]);
  expect((web as any).data?.ok===true).toBe(ok);
  expect(setPageReview).toHaveBeenCalledTimes(ok?1:0);
  setPageReview.mockClear();
  const result=await api.request("/review",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({path,status:"reviewed",coverage_ack:ack})});
  expect(result.status).toBe(ok?200:409);
  expect(setPageReview).toHaveBeenCalledTimes(ok?1:0);
});

it.each([
  ["queued", undefined, false], ["failed", undefined, false], ["stale", undefined, false], ["incomplete", undefined, false],
  ["queued", at, true], ["incomplete", at, true], ["complete", undefined, true],
] as const)("does not mark a topic Reviewed unasked while its investigation is %s", async (status, ack, ok) => {
  const path = "/matters/a";
  getPageReview.mockResolvedValue({ ...row(path, "Coverage checked: 2 entries compared with the available records."),
    ai_investigation: { version: 1, status, job: 1, digest: "d", queued_at: at } });
  const form = new URLSearchParams({ intent: "reviewed", path, ...(ack ? { coverage_ack: ack } : {}) });
  const web = await action({ request: new Request("https://openlangford.ca/api/page-review", { method: "POST", body: form }), context: {}, params: {} } as Parameters<typeof action>[0]);
  expect((web as any).data?.ok === true).toBe(ok);
  expect(setPageReview).toHaveBeenCalledTimes(ok ? 1 : 0);
});
