import { afterEach, describe, expect, it, vi } from "vitest";
import { action } from "../../app/routes/api.page-review";
import { PageMovedError, renderPage, setPageRenderer } from "../../app/lib/page-render.server";

const { setPageReview, listSuggestions, from, finish, moderation } = vi.hoisted(() => ({
  setPageReview: vi.fn(), listSuggestions: vi.fn(), from: vi.fn(), finish: vi.fn(), moderation: vi.fn(),
}));

vi.mock("../../app/lib/auth.server", async (importOriginal) => ({
  ...await importOriginal<object>(), requireModerator: moderation,
}));
vi.mock("../../app/lib/supabase.server", () => ({ getSupabaseAdminClient: () => ({ from }) }));
vi.mock("../../app/services/page-reviews.server", async (importOriginal) => ({
  ...await importOriginal<object>(), setPageReview,
}));
vi.mock("../../app/services/page-links.server", async (importOriginal) => ({
  ...await importOriginal<object>(), listSuggestions, matterForPath: async () => 41,
}));

const origin = "https://openlangford.ca";
const oldPath = "/matters/waste-management-contract-scope";
const newPath = "/matters/residential-and-public-waste-collection";

afterEach(() => vi.resetAllMocks());

describe("Fix on a stale topic page", () => {
  it("opens the current topic without applying pre-merge flags or approved suggestions to it", async () => {
    moderation.mockResolvedValue({ id: "editor", staffRole: "admin" });
    const select = vi.fn().mockReturnValue({
      eq: vi.fn().mockReturnValue({
        maybeSingle: async () => ({ data: { ai_flags: [{ key: "background-1372", verdict: "agree" }] } }),
      }),
    });
    from.mockReturnValue({
      select,
      update: (patch: unknown) => ({ eq: (...filter: unknown[]) => finish(patch, filter) }),
    });
    const render = vi.fn(async (_request: Request) => Response.redirect(origin + newPath, 301));
    setPageRenderer(render);

    const response = await action({
      request: new Request(origin + "/api/page-review", {
        method: "POST",
        body: new URLSearchParams({ intent: "needs_work", path: oldPath }),
      }),
      context: {},
      params: {},
    } as Parameters<typeof action>[0]);

    expect(response).toBeInstanceOf(Response);
    expect(response).toMatchObject({ status: 303 });
    const headers = (response as Response).headers;
    expect(headers.get("Location")).toBe(newPath);
    expect(headers.get("Cache-Control")).toContain("no-store");
    expect(new URL(render.mock.calls[0]?.[0]?.url ?? "", origin).pathname).toBe(oldPath);
    expect(setPageReview).toHaveBeenCalledOnce();
    expect(finish).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ status: "needs_work", agent_note: expect.stringContaining("merged") }), ["path", oldPath],
    );
    expect(listSuggestions).not.toHaveBeenCalled();
    expect(from).toHaveBeenNthCalledWith(1, "page_reviews");
    expect(from).toHaveBeenNthCalledWith(2, "page_reviews");
    expect(from).toHaveBeenCalledTimes(2);
  });

  it("only recognizes a different same-origin topic as a safe move target", async () => {
    for (const location of ["https://example.org" + newPath, oldPath, "/login"]) {
      setPageRenderer(async () => new Response(null, { status: 301, headers: { Location: location } }));
      const error = await renderPage(origin, oldPath).catch((e) => e);
      expect(error).not.toBeInstanceOf(PageMovedError);
      expect(error.message).toBe("The page returned 301.");
    }
  });
});
