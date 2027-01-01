// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createMemoryRouter, Outlet, RouterProvider, useLoaderData } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QuickJump } from "~/components/search/quick-jump";
import SearchRoute from "~/routes/search";
import { askUrl, searchUrl, shouldAutoAsk } from "~/lib/search-ask";

vi.mock("~/lib/supabase.server", () => ({ createSupabaseServerClient: vi.fn() }));
vi.mock("~/lib/analytics", () => ({ trackEvent: vi.fn() }));

const QUESTION = "what was the most discussed topic this year?";
const HUMAN_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";

describe("search-ask helpers", () => {
  it("builds an ask URL with mode=ai and a plain search URL without it", () => {
    expect(askUrl(QUESTION)).toBe(`/search?q=${encodeURIComponent(QUESTION).replace(/%20/g, "+")}&mode=ai`);
    expect(askUrl("housing", { person: "Jane Doe", other: undefined })).toBe("/search?q=housing&mode=ai&person=Jane+Doe");
    expect(searchUrl("bylaw 2299")).toBe("/search?q=bylaw+2299");
  });

  it("auto-asks only for explicit mode=ai, no cached answer, AI available, and a human visitor", () => {
    const base = { query: QUESTION, mode: "ai", cachedId: null, aiSearchAvailable: true, userAgent: HUMAN_UA };
    expect(shouldAutoAsk(base)).toBe(true);
    expect(shouldAutoAsk({ ...base, mode: null })).toBe(false);
    expect(shouldAutoAsk({ ...base, mode: "keyword" })).toBe(false);
    expect(shouldAutoAsk({ ...base, cachedId: "abc123" })).toBe(false);
    expect(shouldAutoAsk({ ...base, aiSearchAvailable: false })).toBe(false);
    expect(shouldAutoAsk({ ...base, query: " " })).toBe(false);
    expect(shouldAutoAsk({ ...base, userAgent: null })).toBe(false);
    expect(shouldAutoAsk({ ...base, userAgent: "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)" })).toBe(false);
  });
});

describe("Ask from the ⌘K palette", () => {
  let root: Root;
  let host: HTMLDivElement;
  let eventSources: string[];
  let stream: { onmessage?: (event: { data: string }) => void; onerror?: () => void; close: () => void };

  beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    eventSources = [];
    vi.stubGlobal("EventSource", class {
      onmessage?: (event: { data: string }) => void;
      onerror?: () => void;
      constructor(url: string) { eventSources.push(url); stream = this; }
      close = vi.fn();
    });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => ({
      ok: true,
      json: async () => (String(url).startsWith("/api/quick-search") ? { matches: [] } : { results: [] }),
    })));
    Object.defineProperty(window.navigator, "userAgent", { value: HUMAN_UA, configurable: true });
    // Radix Dialog needs these in jsdom.
    (globalThis as any).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
  });

  function SearchWithData() {
    const loaderData = useLoaderData() as any;
    return h(SearchRoute as any, { loaderData });
  }

  async function render(initialPath: string, aiSearchAvailable = true) {
    const router = createMemoryRouter(
      [{
        id: "root",
        path: "/",
        loader: () => ({ aiSearchAvailable, municipality: { short_name: "Langford" } }),
        element: h("div", null, h(QuickJump), h(Outlet)),
        children: [
          { index: true, element: h("p", null, "home") },
          {
            path: "search",
            loader: ({ request }: { request: Request }) => {
              const url = new URL(request.url);
              return { query: url.searchParams.get("q") || "", cachedId: null, intent: null, results: null, councilTerms: [] };
            },
            element: h(SearchWithData),
          },
        ],
      }],
      { initialEntries: [initialPath] },
    );
    await act(async () => root.render(h(RouterProvider, { router })));
    return router;
  }

  async function typeIntoPalette(text: string) {
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }));
    });
    const input = document.querySelector('input[role="combobox"]') as HTMLInputElement;
    expect(input).toBeTruthy();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  function option(label: RegExp) {
    const el = [...document.querySelectorAll('[role="option"]')].find((o) => label.test(o.textContent || ""));
    expect(el).toBeTruthy();
    return el as HTMLElement;
  }

  it("keeps the full address on Enter and makes street mentions opt-in", async () => {
    const query = "9999 Blue Spruce Crescent";
    const matches = [{ type: "street", id: 27, title: "Sidewalk project", href: "/meetings/council#item-27", exact: false }];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => ({
      ok: true,
      json: async () => url.startsWith("/api/quick-search") ? { matches } : { results: [] },
    })));
    const router = await render("/");
    await typeIntoPalette(query);
    await act(async () => { await new Promise((r) => setTimeout(r, 200)); });
    expect(option(/^Search everything/).getAttribute("aria-selected")).toBe("true");
    expect(option(/Sidewalk project/).getAttribute("aria-selected")).toBe("false");
    const input = document.querySelector('input[role="combobox"]')!;
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(router.state.location.pathname).toBe("/search");
    expect(new URLSearchParams(router.state.location.search).get("q")).toBe(query);
    expect(eventSources).toHaveLength(0);
    expect(document.body.textContent).toContain("No property page found");
    expect(document.body.textContent).not.toContain("No results found");
    expect(document.querySelector('a[href="/meetings/council#item-27"]')).not.toBeNull();
  });

  it("shows property results once and keeps the Properties filter in the URL and keyword request", async () => {
    const title = "12 Blue Spruce Crescent";
    const slug = "12-blue-spruce-crescent";
    const matches = [{ type: "property", title, href: "/properties/" + slug, exact: true }];
    const results = [{ type: "property", id: 1, title, property_slug: slug, meeting_date: "2025-04-01" }];
    const requests: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      requests.push(url);
      return { ok: true, json: async () => url.startsWith("/api/quick-search") ? { matches } : { results } };
    }));
    const router = await render(searchUrl(title));
    expect(document.querySelectorAll(`a[href="/properties/${slug}"]`)).toHaveLength(1);
    const chip = () => [...document.querySelectorAll("button")].find((el) => el.textContent?.startsWith("Properties"))!;
    expect(chip().textContent).toContain("1");
    await act(async () => chip().click());
    expect(chip().getAttribute("aria-pressed")).toBe("true");
    expect(new URLSearchParams(router.state.location.search).getAll("type")).toEqual(["property"]);
    expect(requests.some((url) => url.startsWith("/api/search?") && url.includes("type=property"))).toBe(true);
    expect(eventSources).toHaveLength(0);
  });

  it("goes straight to the AI answer for the question, with no second click", async () => {
    const router = await render("/");
    await typeIntoPalette(QUESTION);
    await act(async () => {
      option(/^Ask:/).dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });

    expect(router.state.location.pathname).toBe("/search");
    const params = new URLSearchParams(router.state.location.search);
    expect(params.get("q")).toBe(QUESTION);
    expect(params.get("mode")).toBe("ai");

    expect(eventSources).toHaveLength(1);
    const streamParams = new URLSearchParams(eventSources[0].split("?")[1]);
    expect(streamParams.get("q")).toBe(QUESTION);
    expect(streamParams.get("mode")).toBe("ai");
    expect(document.body.textContent).not.toContain("Looking for an explanation?");
  });

  it.each(["answer_unavailable", "budget_exhausted", "disconnect", "done"])(
    "reuses matching records without a second search after %s",
    async (failure) => {
      await render(askUrl(QUESTION, { type: "matter" }));
      expect(document.querySelector('section[aria-label="Answer"]')).not.toBeNull();
      await act(async () => {
        if (failure === "disconnect") stream.onerror?.();
        else stream.onmessage?.({ data: JSON.stringify({ type: failure }) });
      });

      expect(stream.close).toHaveBeenCalledTimes(1);
      expect(document.querySelector('section[aria-label="Answer"]')).toBeNull();
      expect(document.body.textContent).toContain("Showing regular search results instead.");
      expect(document.querySelector('section[aria-label="Results"]')).not.toBeNull();
      const keywordRequests = vi.mocked(fetch).mock.calls.map(([url]) => String(url)).filter((url) => url.includes("mode=keyword"));
      expect(keywordRequests).toHaveLength(1);
      const params = new URLSearchParams(keywordRequests[0].split("?")[1]);
      expect(params.get("q")).toBe(QUESTION);
      expect(params.get("type")).toBe("matter");
    },
  );

  it("loads only regular search when AI is already unavailable", async () => {
    await render(askUrl(QUESTION), false);
    expect(eventSources).toHaveLength(0);
    expect(document.body.textContent).toContain("Showing regular search results instead.");
    expect(document.querySelector('section[aria-label="Results"]')).not.toBeNull();
  });

  it("discards a partial answer when the server reports failure", async () => {
    await render(askUrl(QUESTION));
    await act(async () => {
      stream.onmessage?.({ data: JSON.stringify({ type: "final_answer_chunk", chunk: "Partial generated text" }) });
    });
    expect(document.body.textContent).toContain("Partial generated text");
    await act(async () => {
      stream.onmessage?.({ data: JSON.stringify({ type: "answer_unavailable" }) });
    });
    expect(document.body.textContent).not.toContain("Partial generated text");
  });

  it("retains a successful answer alongside records", async () => {
    await render(askUrl(QUESTION));
    await act(async () => {
      stream.onmessage?.({ data: JSON.stringify({ type: "final_answer_chunk", chunk: "A complete answer." }) });
      stream.onmessage?.({ data: JSON.stringify({ type: "done" }) });
    });
    expect(document.body.textContent).toContain("A complete answer.");
    expect(document.body.textContent).not.toContain("Showing regular search results instead.");
  });

  it("keeps 'Search everything' as a plain records search", async () => {
    const router = await render("/");
    await typeIntoPalette(QUESTION);
    await act(async () => {
      option(/^Search everything/).dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });

    expect(router.state.location.pathname).toBe("/search");
    expect(new URLSearchParams(router.state.location.search).get("mode")).toBeNull();
    expect(eventSources).toHaveLength(0);
    expect(document.body.textContent).toContain("Looking for an explanation?");
  });

  it("does not start an AI answer for crawlers on a mode=ai URL", async () => {
    Object.defineProperty(window.navigator, "userAgent", {
      value: "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
      configurable: true,
    });
    await render(askUrl(QUESTION));
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(eventSources).toHaveLength(0);
  });
});
