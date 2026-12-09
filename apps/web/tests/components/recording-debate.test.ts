// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { RecordingDebate } from "../../app/components/meeting/RecordingDebate";
import { contextTimestamp, recordingContext, type RecordingContext } from "../../app/lib/recording-context";

const context: RecordingContext = {
  itemId: 13775,
  title: "Curbside collection",
  recordingUrl: "https://video.isilive.ca/langford/council.mp4",
  points: [
    { title: "The mayor steps aside", text: "The acting mayor takes the chair.", seconds: 5538 },
    { title: "Council closes the tender", text: "No contract is awarded.", seconds: 6300 },
  ],
  background: [{
    title: "What staff estimated",
    text: "The figure was a budget estimate.",
    sources: [{ label: "Staff report", href: "https://example.org/report" }],
  }],
};

it("renders the debate and its sources without requiring a disclosure, and keeps seek links", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const watch = vi.fn();
  try {
    await act(async () => root.render(createElement(RecordingDebate, { context, watch })));
    expect(host.querySelector("details")).toBeNull();
    const links = [...host.querySelectorAll("ol a")];
    expect(links.map(link => link.textContent)).toEqual(["1:32:18", "1:45:00"]);
    expect(links[0].getAttribute("href")).toBe(contextTimestamp(context, 5538));
    expect(host.querySelector('a[href="https://example.org/report"]')?.textContent).toBe("Staff report");
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    await act(async () => { links[0].dispatchEvent(click); });
    expect(click.defaultPrevented).toBe(true);
    expect(watch).toHaveBeenCalledExactlyOnceWith(5538);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("renders evidence as ordinary links and preserves surrounding text", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const watch = vi.fn();
  const text = "The City’s survey reported costs. <b>Private service</b> varies.";
  const href = "https://example.org/survey#:~:text=Costs";
  const parsed = recordingContext({ recording_context: { ...context, points: [{
    ...context.points[0], text, inlineSources: [
      { label: "City’s survey", href },
      { label: "reported costs", href: "javascript:alert(1)" },
    ],
  }] } });
  try {
    await act(async () => root.render(createElement(RecordingDebate, { context: parsed!, watch })));
    const paragraph = host.querySelector("ol p")!;
    expect(paragraph.textContent).toBe(text);
    expect(paragraph.querySelector("b")).toBeNull();
    expect(paragraph.querySelectorAll("a")).toHaveLength(1);
    const evidence = paragraph.querySelector("a")!;
    expect(evidence.textContent).toBe("City’s survey");
    expect(evidence.getAttribute("href")).toBe(href);
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    await act(async () => { evidence.dispatchEvent(click); });
    expect(click.defaultPrevented).toBe(false);
    expect(watch).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
