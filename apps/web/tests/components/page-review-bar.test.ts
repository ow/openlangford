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

// The investigation that follows a topic's check: the bar shows where it stands and what it found, whatever the outcome.
const CHECKED = "2027-01-01T20:00:00Z";
const third = { date: "2022-03-01", ref: "item:21", quote: "That Council give Bylaw No. 3011 third reading. | RESULT: CARRIED" };
const adoption = { date: "2022-04-19", ref: "item:3802", quote: "That Council adopt Bylaw No. 3011. | RESULT: CARRIED" };
const found: PageFlag = {
  key: null, problem: "page_issue", source: "investigation", finding: "stale_status", verdict: null, excerpt: "Where it stands: one step from final approval.",
  reason: "The page says one step from final approval, but Council adopted Bylaw No. 3011 on April 19, 2022.",
  fix: "Update the current status, preserving the earlier step: 2022-04-19: Council adopted Bylaw No. 3011.",
  research: { verdict: "supported", verified: false, explanation: "", ref: adoption.ref, quote: adoption.quote, sources: [third, adoption] },
};
const report = (over: Partial<NonNullable<PageReview["ai_investigation"]>>): NonNullable<PageReview["ai_investigation"]> =>
  ({ version: 1, status: "queued", job: 7, digest: "d", queued_at: CHECKED, ...over });
const investigated = (flags: PageFlag[], investigation: NonNullable<PageReview["ai_investigation"]>): PageReview =>
  ({ ...review(flags, CHECKED), ai_page_issue: "Coverage checked: 2 entries compared with the available records.", ai_investigation: investigation });
async function topicBar(answer: () => object) {
  const post = vi.fn();
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === "POST") { post(init.body); return Response.json({ ok: true, ...answer() }); }
    return Response.json({ path: PATH, links: null, ...answer() });
  }));
  const router = createMemoryRouter([{ path: "/matters/:slug", element: h(PageReviewBar) }, { path: "/admin/reviews/next", element: h("div", null, "Next") }], { initialEntries: [PATH] });
  await act(async () => root.render(h(RouterProvider, { router })));
  await settle();
  return post;
}
const panel = () => host.querySelector<HTMLElement>('[aria-label="Investigation of the records"]');

it.each(["queued", "running"] as const)("never calls a page with no flags clean while its investigation is %s, and says it can be left", async (state) => {
  const stored = investigated([], report({}));
  const post = await topicBar(() => ({ review: stored, investigation: state }));
  expect(byText("Investigating…")).toBeTruthy();
  expect(byText("Checked")).toBeUndefined();
  expect(host.textContent).toContain("No flags so far · still investigating");
  expect(host.textContent).not.toContain("No problems flagged");
  expect(panel()?.dataset.investigation).toBe(state);
  expect(panel()?.textContent).toContain(state === "queued" ? "Waiting for the Studio" : "You can leave: the result is kept here.");
  // Reviewed is one deliberate step further away, not a default.
  await act(async () => buttons("Mark reviewed")[0].click());
  await settle();
  expect(post).not.toHaveBeenCalled();
  expect(host.textContent).toContain("The investigation has no result");
  await act(async () => byText("Acknowledge and mark Reviewed")!.click());
  await settle();
  expect(post.mock.calls[0][0].get("coverage_ack")).toBe(CHECKED);
});

it("shows an unfinished investigation's sourced finding to rate, what it looked into, and what it did not finish", async () => {
  const stored = investigated([found], report({
    status: "incomplete", added: 1, finished_at: "2027-01-01T20:14:00Z", counts: { searches: 6, reads: 4, turns: 9, seconds: 410 },
    searched: ["Every record naming “Bylaw 3011”", "Recorded decisions on “Bylaw 3011”"],
    timeline: [{ ...third, what: "Council gave Bylaw No. 3011 third reading.", outcome: "reading" }, { ...adoption, what: "Council adopted Bylaw No. 3011.", outcome: "adopted" }],
    leads: [{ what: "Whether Bylaw No. 3027 covers the same land", status: "open" }],
    gaps: ["One lead was not followed to the end: Whether Bylaw No. 3027 covers the same land"],
    findings: [{ kind: "stale_status", key: null, detail: found.reason, suggestion: found.fix!, sources: [third, adoption], flagged: true }],
  }));
  const post = await topicBar(() => ({ review: stored, investigation: "incomplete" }));
  // One flag to rate, like any other, labelled for what it is and unrated.
  expect(host.textContent).toContain("1 of 1 flag still open");
  expect(host.textContent).toContain("Status out of date · from the records");
  expect(host.textContent).toContain("Suggested fix: Update the current status");
  expect(buttons("Yes, fix it").map((b) => b.getAttribute("aria-pressed"))).toEqual(["false"]);
  expect(byText("Fix 1")).toBeUndefined();
  // Both records it rests on, each openable, not only the last.
  expect(host.textContent).toContain("The 2 records it rests on · read again at Fix");
  const links = [...host.querySelectorAll<HTMLAnchorElement>('a[href^="/admin/reviews/evidence"]')].map((a) => new URLSearchParams(a.href.split("?")[1]).get("ref"));
  expect(links).toEqual(expect.arrayContaining(["item:21", "item:3802"]));
  // The report: honest about being incomplete, with what was done and what was not.
  const text = panel()!.textContent!;
  expect(panel()!.dataset.investigation).toBe("incomplete");
  expect(text).toContain("It did not finish. It added the 1 flag below");
  expect(text).toContain("6 lookups · 4 records read · 7 min");
  // Dates read as a reader writes them; the record's own words stay exactly as quoted.
  expect(text).toContain("Mar 1, 2022 · Council gave Bylaw No. 3011 third reading.");
  expect(text).not.toContain("2022-03-01");
  // A finding about the whole page does not print the whole page under it.
  expect(host.textContent).not.toContain(found.excerpt);
  expect(text).toContain("Not finished");
  expect(text).toContain("One lead was not followed to the end");
  expect(text).toContain("What it looked into (2)");
  expect(text).toContain("Recorded decisions on “Bylaw 3011”");
  expect(text).toContain("What the records show (2 dated steps)");
  expect(text).toContain("Leads it left open (1)");
  expect(text).not.toContain("not in the flag list");
  // Nothing is approved for the editor: rating it is what arms Fix.
  await act(async () => buttons("Yes, fix it")[0].click());
  await settle();
  expect(byText("Fix 1")).toBeTruthy();
  expect(post.mock.calls.map(([body]) => body.get("intent"))).toEqual(["rate"]);  // a rating, and no fix
});

type Unfinished = ["incomplete" | "failed" | "stale", Partial<NonNullable<PageReview["ai_investigation"]>>, string, string];
it.each<Unfinished>([
  ["incomplete", { gaps: ["It ran out of time before it finished."] }, "No flags · investigation incomplete", "It did not finish and proved nothing to change."],
  ["failed", { gaps: ["It ran past the Studio's 30-minute limit and was stopped."] }, "No flags · investigation did not finish", "It produced no result, and added nothing."],
  ["stale", { findings: [{ kind: "stale_status", key: null, detail: found.reason, suggestion: found.fix!, sources: [adoption], flagged: false }] },
    "No flags · investigation did not finish", "The page changed while it ran, so nothing was added to the flags."],
])("reports a %s investigation as unfinished work, not as a checked page", async (status, extra, heading, line) => {
  const stored = investigated([], report({ status, added: 0, ...extra }));
  await topicBar(() => ({ review: stored, investigation: status }));
  expect(byText("Incomplete")).toBeTruthy();
  expect(byText("Checked")).toBeUndefined();
  expect(host.textContent).toContain(heading);
  expect(host.textContent).not.toContain("No problems flagged");
  expect(panel()!.textContent).toContain(line);
  if (status === "stale") {
    // What it found on the earlier text is shown with its source, and is not a flag to approve.
    expect(panel()!.textContent).toContain("Found on the earlier version of the page (1)");
    expect(panel()!.textContent).toContain(adoption.quote);
    expect(buttons("Yes, fix it")).toHaveLength(0);
  } else expect(panel()!.textContent).toContain(extra.gaps![0]);
  // None of these can vouch for the page, so Reviewed takes a deliberate second step.
  const post = vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "POST").length;
  await act(async () => buttons("Mark reviewed")[0].click());
  await settle();
  expect(vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(post);
  expect(host.textContent).toContain(status === "incomplete" ? "The investigation did not finish" : "The investigation has no result");
  expect(byText("Acknowledge and mark Reviewed")).toBeTruthy();
});

// From a real run: the reader denied a permit the investigation had verified from the vote; the reader alone flagged
// an unrelated request; and the investigation proved the adoption of the bylaw next door.
it("shows what the investigation found beside the check's own flags, and a neighbour's decision apart from them", async () => {
  const vote = { date: "2017-01-16", ref: "item:2240", quote: "That Council approve issuing the development permit. | RESULT: CARRIED" };
  const choir = { date: "2010-02-01", ref: "item:12", quote: "That Council approve the request of the Lakeside Choir Society. | RESULT: CARRIED" };
  const next = { date: "2022-04-19", ref: "item:3803", quote: "That Council adopt Bylaw No. 3027. | RESULT: CARRIED" };
  const denied: PageFlag = { key: "agenda-40", problem: "unsupported", verdict: null, excerpt: "Council issued the permit.", reason: "No record shows the permit was issued." };
  const otherStory: PageFlag = { key: "agenda-12", problem: "different_story", verdict: null, excerpt: "A grant request.", reason: "This is another society's request." };
  const vague: PageFlag = { key: "agenda-41", problem: "generic_text", verdict: null, excerpt: "Council considered it.", reason: "Says nothing specific." };
  const stored = investigated([denied, otherStory, vague], report({
    status: "incomplete", added: 0, gaps: ["One lead was not followed to the end: another file"],
    confirmed: [{ key: "agenda-40", sources: [vote] }, { key: "agenda-41", sources: [vote] }],
    findings: [
      // Not added as a second flag on an entry the reader already flagged: its record is shown with that flag.
      { kind: "different_subject", key: "agenda-12", detail: "This entry's record is the choir's request.", suggestion: "Take this entry off this page.", sources: [choir], flagged: true },
      { kind: "missing_outcome", key: "related-1076", detail: "Council adopted Bylaw No. 3027 on April 19, 2022.", suggestion: "", sources: [next], flagged: false,
        elsewhere: "This is about a related topic, which has its own page." },
    ],
  }));
  const post = await topicBar(() => ({ review: stored, investigation: "incomplete" }));
  const beside = [...host.querySelectorAll<HTMLElement>("[data-investigation-beside]")].map((el) => el.textContent!);
  expect(beside).toHaveLength(2);
  // The flag that denies the permit carries the vote the investigation verified. Nothing is rated for the editor.
  expect(beside[0]).toContain("It found this entry in the record. Read it before you agree that something here is wrong.");
  expect(beside[0]).toContain(vote.quote);
  // The reader's flag carries the record that backs it; a style flag gets no record it has no use for.
  expect(beside[1]).toContain("Different subject. This entry's record is the choir's request.");
  expect(beside[1]).toContain(choir.quote);
  expect(host.textContent).toContain("3 of 3 flags still open");
  expect(buttons("Yes, fix it").map((b) => b.getAttribute("aria-pressed"))).toEqual(["false", "false", "false"]);
  // The neighbour's adoption is true, shown with its record, and not something to approve here.
  const text = panel()!.textContent!;
  expect(text).toContain("It did not finish and added no flag of its own. What it did find is shown with the flag it bears on, below.");
  expect(text).toContain("About another topic or bylaw (1)");
  expect(text).toContain("Nothing is proposed for this page.");
  expect(text).toContain("This is about a related topic, which has its own page.");
  expect(text).toContain(next.quote);
  expect(text).not.toContain("not in the flag list");
  expect(post).not.toHaveBeenCalled();
});

it("lists a reported finding that is not in the flag list, so a lost flag is never silent", async () => {
  const stored = investigated([], report({ status: "complete", added: 1,
    findings: [{ kind: "stale_status", key: null, detail: found.reason, suggestion: found.fix!, sources: [adoption], flagged: true }] }));
  await topicBar(() => ({ review: stored, investigation: "complete" }));
  expect(panel()!.textContent).toContain("Found, not in the flag list (1)");
  expect(panel()!.textContent).toContain(found.reason);
});

it("lists a decision the page already shows under its own heading, with nothing to approve and not as a lost flag", async () => {
  const why = "The timeline already shows this decision (January 17, 2022 · Council · TUP21-0005), and the summary and status above it say nothing that it changes.";
  const stored = investigated([], report({ status: "complete", added: 0,
    findings: [{ kind: "superseded_detail", key: null, detail: "Page presents the permit as issued on December 20, 2021.", suggestion: "", sources: [adoption], flagged: false, shown: why }] }));
  const post = await topicBar(() => ({ review: stored, investigation: "complete" }));
  const text = panel()!.textContent!;
  expect(text).toContain("Already on this page (1)");
  expect(text).toContain("Nothing is proposed for these.");
  expect(text).toContain(why);
  expect(text).toContain(adoption.quote);
  // The model's own claim about the page did not hold, so it is not repeated to the editor.
  expect(text).not.toContain("Page presents the permit as issued");
  expect(text).not.toContain("not in the flag list");
  expect(buttons("Yes, fix it")).toHaveLength(0);
  expect(post).not.toHaveBeenCalled();
});

it("lists a proven step that no agenda item records as an observation, with its source and nothing to approve", async () => {
  const why = "Fix has no timeline entry to add for this: the cited minutes passage is filed under no agenda item, no motion row holds the quoted words and the minutes around them name no one agenda item, "
    + "so which item to add is left for a person. None of this topic's own entries is from that meeting.";
  const detail = "The records show this step of the topic's own: 2022-04-19: Council adopted Bylaw No. 3011.";
  const stored = investigated([], report({ status: "complete", added: 0,
    findings: [{ kind: "missing_outcome", key: null, detail, suggestion: "", sources: [adoption], flagged: false, observed: why }] }));
  const post = await topicBar(() => ({ review: stored, investigation: "complete" }));
  const text = panel()!.textContent!;
  expect(text).toContain("In the records, not proposed as an edit (1)");
  expect(text).toContain("a timeline entry needs an agenda item to link");
  expect(text).toContain(detail);
  expect(text).toContain(why);
  expect(text).toContain(adoption.quote);
  // Open without a click, and not mistaken for a flag that was lost or a flag to rate.
  expect(panel()!.querySelector("details[data-observed]")!.hasAttribute("open")).toBe(true);
  expect(text).not.toContain("not in the flag list");
  expect(buttons("Yes, fix it")).toHaveLength(0);
  expect(post).not.toHaveBeenCalled();
});

it("keeps asking while the investigation runs and opens the panel with its flags when it finishes", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    let stored = investigated([], report({}));
    let state: string = "running";
    await topicBar(() => ({ review: stored, investigation: state }));
    await act(async () => buttons("Close")[0].click());
    expect(panel()).toBeNull();
    const calls = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length;
    await act(async () => { vi.advanceTimersByTime(15_000); });
    await settle();
    expect((fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBe(calls + 1);
    stored = investigated([found], report({ status: "complete", added: 1 }));
    state = "complete";
    await act(async () => { vi.advanceTimersByTime(15_000); });
    await settle();
    expect(panel()?.dataset.investigation).toBe("complete");
    expect(host.textContent).toContain("1 of 1 flag still open");
    // Finished: it stops asking.
    const after = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length;
    await act(async () => { vi.advanceTimersByTime(60_000); });
    expect((fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBe(after);
  } finally {
    vi.useRealTimers();
  }
});
