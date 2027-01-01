// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PageReviewBar } from "~/components/admin/page-review-bar";
import type { PageFlag, PageReview } from "~/lib/page-review-types";

const PATH = "/matters/a-topic";
const flag = (key: string, reason: string): PageFlag => ({ key, problem: "different_story", reason, excerpt: reason, verdict: null });
const review = (flags: PageFlag[], checkedAt: string): PageReview => ({
  path: PATH, kind: "matters", title: "A topic", status: null, note: null, reviewed_at: null, ai_flags: flags,
  ai_page_issue: null, ai_summary: "A summary.", ai_entries: 3, ai_checked_at: checkedAt, agent_note: null, agent_at: null,
});

let root: Root, host: HTMLDivElement;
beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); });
const buttons = (label: string) => [...host.querySelectorAll<HTMLButtonElement>(`button[aria-label="${label}"]`)];
const byText = (text: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === text);

it("doesn't carry a 👍 over to a different flag when Check again replaces the list", async () => {
  // The stored state the bar reads; ratings are saved straight to it, and Check again replaces the flags.
  let stored = review([flag("mention-1", "First old flag"), flag("mention-2", "Second old flag")], "2026-11-03T21:00:00Z");
  // The bar talks to /api/page-review with plain fetches (lib/use-json-fetcher): GET loads the page's review, POST
  // saves a rating or runs a check.
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
    if (!init || init.method !== "POST") return Response.json({ path: PATH, review: stored, links: null });
    const body = init.body as FormData;
    if (body.get("intent") === "rate") {
      const flags = [...stored.ai_flags!];
      flags[Number(body.get("index"))] = { ...flags[Number(body.get("index"))], verdict: body.get("verdict") as "agree" };
      stored = { ...stored, ai_flags: flags };
      return new Response("{}", { status: 200 });
    }
    // Check again: the new check flags other entries; nothing on them has been rated.
    stored = review([flag("mention-7", "New flag"), flag("mention-8", "Another new flag"), flag("mention-9", "Third")], "2026-11-03T21:05:00Z");
    return Response.json({ ok: true, review: stored, links: null, message: null });
  }));
  const router = createMemoryRouter([{ path: "/matters/:slug", element: h(PageReviewBar) }, { path: "/admin/reviews/next", element: h("div", null, "Next") }], { initialEntries: [PATH] });
  await act(async () => root.render(h(RouterProvider, { router })));
  await settle();

  await act(async () => buttons("Yes, fix it")[0].click());
  await settle();
  expect(buttons("Yes, fix it")[0].getAttribute("aria-pressed")).toBe("true");
  expect(byText("Fix 1")).toBeTruthy();

  await act(async () => byText("Check again")!.click());
  await settle();
  expect(host.textContent).toContain("New flag");
  // The server holds no rating for the new first flag, so the bar mustn't show one or offer to fix it.
  expect(buttons("Yes, fix it").map((b) => b.getAttribute("aria-pressed"))).toEqual(["false", "false", "false"]);
  expect(byText("Fix 1")).toBeUndefined();
  expect(byText("Needs work")).toBeTruthy();
});

it("shows a failed save in the bar instead of throwing to the page's error boundary", async () => {
  const stored = review([flag("mention-1", "First old flag")], "2026-11-03T21:00:00Z");
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
    if (!init || init.method !== "POST") return Response.json({ path: PATH, review: stored, links: null });
    if ((init.body as FormData).get("intent") === "rate") return new Response("{}", { status: 200 });
    throw new TypeError("Load failed");  // what iOS Safari says when it cancels a request
  }));
  const router = createMemoryRouter([{ path: "/matters/:slug", element: h(PageReviewBar) }, { path: "/admin/reviews/next", element: h("div", null, "Next") }], { initialEntries: [PATH] });
  await act(async () => root.render(h(RouterProvider, { router })));
  await settle();
  await act(async () => byText("Check again")!.click());
  await settle();
  expect(host.textContent).toContain("Couldn't reach the server");
  expect(host.textContent).toContain("First old flag");  // the bar is still there
  expect(host.textContent).not.toContain("This page didn't load");
});

it.each([null, "queued", "running", "succeeded", "failed"])("keeps an icon-only Next button usable with status %s", async (checkStatus) => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({
    path: PATH, links: null, checkStatus, review: checkStatus === "succeeded" ? review([], "2026-11-03T21:00:00Z") : null,
  })));
  const router = createMemoryRouter([
    { path: "/matters/:slug", element: h(PageReviewBar) },
    { path: "/admin/reviews/next", element: h("div", null, "Next") },
  ], { initialEntries: [PATH] });
  await act(async () => root.render(h(RouterProvider, { router })));
  await settle();
  const next = buttons("Next page");
  expect(next).toHaveLength(1);
  expect(next[0].textContent).toBe("");
  expect(next[0].querySelector("svg")).not.toBeNull();
  expect(next[0].disabled).toBe(false);
  if (checkStatus === "queued" || checkStatus === "running") {
    expect(host.querySelector('a[href="/admin/reviews"]')).toBeNull();
    expect(host.querySelector('[role="group"]')?.querySelectorAll("button")).toHaveLength(1);
    expect(host.querySelector('[role="status"]')).not.toBeNull();
  } else {
    expect(buttons("More actions")).toHaveLength(1);
  }
  await act(async () => next[0].click());
  expect(router.state.location.pathname).toBe("/admin/reviews/next");
  expect(new URLSearchParams(router.state.location.search).get("from")).toBe(PATH);
});

it.each([
  [null, "Checked"],
  ["Coverage checked: 3 claims compared.", "Checked"],
  ["Couldn’t verify this topic: no records", "Unverified"],
  ["Coverage incomplete: 3 claims compared; later outcomes not examined.", "Incomplete"],
  ["Coverage verified: source records and later outcomes examined.", "Verified"],
])("shows %s without overstating coverage and requires explicit acknowledgement where needed", async (issue, label) => {
  const stored = { ...review([], "2026-11-03T21:00:00Z"), ai_page_issue: issue };
  const post = vi.fn();
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === "POST") { post(init.body); return Response.json({ ok: true, review: stored }); }
    return Response.json({ path: PATH, review: stored, links: null });
  }));
  const router = createMemoryRouter([{ path: "/matters/:slug", element: h(PageReviewBar) }, { path: "/admin/reviews/next", element: h("div", null, "Next") }], { initialEntries: [PATH] });
  await act(async () => root.render(h(RouterProvider, { router })));
  await settle();
  expect(byText(label)).toBeTruthy();
  await act(async () => buttons("Mark reviewed")[0].click());
  await settle();
  if (label === "Unverified") {
    expect(post).not.toHaveBeenCalled();
    await act(async () => byText("Acknowledge and mark Reviewed")!.click());
    await settle();
    expect(post.mock.calls[0][0].get("coverage_ack")).toBe(stored.ai_checked_at);
  }
  expect(post).toHaveBeenCalledTimes(1);
});

// A meeting page, as the Check of /meetings/2015-10-19-council leaves it (tests/services/check-record-conflict.test.ts).
const MEETING = "/meetings/2015-10-19-council";
const UNSETTLED = "The record disagrees with itself and proves neither step (ITEM 7000 (2015-10-19): the heading over this motion says FIRST READING, and the motion under it adopts Bylaw 1596). An editor has to settle it. Checked 3 of 3 submitted claims; 2 remain unverified.";
async function meetingBar(stored: PageReview) {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ path: MEETING, review: stored, links: null })));
  const router = createMemoryRouter([{ path: "/meetings/:slug", element: h(PageReviewBar) }, { path: "/admin/reviews/next", element: h("div", null, "Next") }], { initialEntries: [MEETING] });
  await act(async () => root.render(h(RouterProvider, { router })));
  await settle();
}
const meetingReview = (issue: string | null, flags: PageFlag[] = []): PageReview =>
  ({ ...review(flags, "2027-01-01T05:55:00Z"), path: MEETING, kind: "meetings", title: "Regular Council", ai_page_issue: issue });

it.each([
  ["as the Check stores it now", "Coverage incomplete: " + UNSETTLED],
  ["as stored before the prefix", UNSETTLED],
  ["a record that couldn't be read", "Not every record could be read: 1 row on the page has no minutes, motions or reports behind it."],
])("reads Incomplete, not Checked, on a meeting page whose statements remain unverified (%s)", async (_name, issue) => {
  await meetingBar(meetingReview(issue));
  // The button on the bar itself, and the panel the bar opens on an unreviewed checked page.
  expect(byText("Incomplete")).toBeTruthy();
  expect(byText("Checked")).toBeUndefined();
  expect(host.textContent).toContain("No flags · incomplete coverage");
  expect(host.textContent).not.toContain("No problems flagged");
  // The reason stays on screen in full.
  expect(host.textContent).toContain(issue.includes("disagrees") ? "the motion under it adopts Bylaw 1596" : "1 row on the page has no minutes");
});

it("keeps a meeting's open flag in front when its coverage is incomplete too", async () => {
  const found: PageFlag = { key: "item-7000", problem: "unsupported", verdict: null, excerpt: "Summary of item 7000: Council adopted Bylaw No. 1596.",
    reason: "Contradicted by the record: Council adopted Bylaw No. 1596 on May 16, 2016. The record says: “That Council adopt Bylaw No. 1596.” (motion:3683).",
    research: { verdict: "contradicted", explanation: "Council adopted Bylaw No. 1596 on May 16, 2016.", quote: "That Council adopt Bylaw No. 1596.", ref: "motion:3683", verified: true } };
  await meetingBar(meetingReview("Coverage incomplete: " + UNSETTLED, [found]));
  // The flag is what the bar asks for first: "Review 1", with the flag and its record link, and the coverage note beside it.
  expect([...host.querySelectorAll("button")].some((b) => /^Review\s*1$/.test(b.textContent?.trim() || ""))).toBe(true);
  expect(byText("Incomplete")).toBeUndefined();
  expect(host.textContent).toContain("1 of 1 flag still open");
  expect(host.textContent).toContain("Contradicted by the record: Council adopted Bylaw No. 1596 on May 16, 2016.");
  expect(host.querySelector('a[href*="ref=motion%3A3683"]')).not.toBeNull();
  expect(host.textContent).toContain("2 remain unverified");
  expect(buttons("Yes, fix it")).toHaveLength(1);
});

it("still reads Checked on a meeting page the Check had nothing to report on", async () => {
  await meetingBar(meetingReview(null));
  expect(byText("Checked")).toBeTruthy();
  expect(host.textContent).toContain("No problems flagged");
  expect(host.textContent).not.toContain("incomplete coverage");
});

it("exposes research quotes as text with a safe record link", async () => {
  const stored = review([{...flag("mention-1","A finding"),research:{verdict:"contradicted",quote:"Original record text",ref:"motion:42",explanation:"It says otherwise.",verified:true}}], "2026-11-03T21:00:00Z");
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ path: PATH, review: stored, links: null })));
  const router = createMemoryRouter([{ path: "/matters/:slug", element: h(PageReviewBar) }, { path: "/admin/reviews/next", element: h("div", null, "Next") }], { initialEntries: [PATH] });
  await act(async () => root.render(h(RouterProvider, { router })));
  await settle();
  expect(host.textContent).toContain("Original record text");
  expect(host.querySelector('a[href="/admin/reviews/evidence?path=%2Fmatters%2Fa-topic&ref=motion%3A42"]')).toBeTruthy();
});

it.each([
  [true, true, "Fixed · checked against the records"],
  [true, false, "Fixed · change seen on page"],
  [false, false, "Applied · not fully verified"],
])("labels applied fixes based on the source check result (%s, %s)", async (holds, checked, label) => {
  const stored = review([{...flag("mention-1","A finding"),verdict:"agree",fixed:true,recheck:{holds,checked,at:"2026-11-03T21:00:00Z",reason:"Recheck detail"}}], "2026-11-03T21:00:00Z");
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ path: PATH, review: stored, links: null })));
  const router = createMemoryRouter([{ path: "/matters/:slug", element: h(PageReviewBar) }], { initialEntries: [PATH] });
  await act(async () => root.render(h(RouterProvider, { router })));
  await settle();
  expect(host.textContent).toContain(label);
  expect(host.textContent).toContain("Recheck detail");
  const heading = host.querySelector(".font-semibold.text-zinc-900");
  expect(heading?.textContent).toBe(holds ? "1 flag resolved" : "Applied · not fully verified");
  expect(byText("Fix 1")).toBeUndefined();
  expect(host.textContent).not.toContain("The agent's fix didn’t hold");
});

async function propertyBar(issue: string, flags: PageFlag[] = []) {
  const path = "/properties/2895-west-shore-parkway";
  const stored = { ...review(flags, "2027-01-01T16:09:00Z"), kind: "properties", path, ai_page_issue: issue };
  const fetch = vi.fn(async () => Response.json({ path, review: stored, links: null, checkStatus: "succeeded" }));
  vi.stubGlobal("fetch", fetch);
  const router = createMemoryRouter([{ path, element: h(PageReviewBar) }], { initialEntries: [path] });
  await act(async () => root.render(h(RouterProvider, { router })));
  await settle();
  return fetch;
}

const SALE = "11 of 12 claims verified. Couldn’t verify: “Council sold 33 m² of closed road for $25,000.”";
it.each([1, 3])("opens %i evidence note(s) on tap, without starting another check", async n => {
  const fetch = await propertyBar(`Coverage notes (${n}): ${SALE}`);
  const button = byText(`Checked · ${n} ${n === 1 ? "note" : "notes"}`)!;
  expect(button.getAttribute("aria-expanded")).toBe("false");
  expect(host.textContent).not.toContain("$25,000");
  await act(async () => button.click());
  expect(button.getAttribute("aria-expanded")).toBe("true");
  expect(host.textContent).toContain(SALE);
  expect(host.textContent).not.toMatch(/Coverage notes|incomplete coverage|No problems flagged/i);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("does not infer completion from a legacy property warning", async () => {
  await propertyBar("Coverage incomplete: " + SALE);
  expect(byText("Incomplete")).toBeTruthy();
  expect(host.textContent).toContain(SALE);
});

it("asks for review of conflicting records even without a proposed correction", async () => {
  await propertyBar("Coverage conflict: The minutes disagree.");
  expect(byText("Review")).toBeTruthy();
  expect(host.textContent).toContain("Conflicting records");
  expect(host.textContent).toContain("The minutes disagree.");
  expect(host.textContent).not.toContain("Coverage conflict:");
});

it.each(["Coverage notes (1): ", "Coverage incomplete: "])("keeps active flags in front of %s", async prefix => {
  await propertyBar(prefix + SALE, [flag("step-1", "This is a different property.")]);
  expect(host.querySelector("button[aria-expanded=true]")?.textContent).toMatch(/Review\s*1/);
  expect(host.textContent).toContain(SALE);
  expect(host.textContent).toContain("This is a different property.");
  if (prefix.includes("incomplete")) expect(host.textContent).toContain("Coverage incomplete");
});
