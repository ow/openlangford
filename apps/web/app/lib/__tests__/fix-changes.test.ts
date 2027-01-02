import { describe, expect, it } from "vitest";
import { changesSummary, pageChanges, topicText, diffParts, type PageSnapshot } from "../fix-changes";

const entry = (key: string, headline: string, description: string, decisions: { id: number; text: string }[] = []) =>
  ({ key, text: `${headline} · ${description}`, agendaHeadline: headline, agendaDescription: description, agendaDecisions: decisions });
const page = (over: Partial<PageSnapshot> = {}): PageSnapshot => ({
  summary: "The bylaw would close part of Strandlund Avenue.", status: "Council agreed to consider adopting the bylaw June 6, 2022.", badge: "No activity since 2022",
  entries: [entry("agenda-3174", "First readings", "Council gave three readings."), entry("agenda-9", "Listed for adoption", "Listed."),
    entry("agenda-4204", "Council agrees to consider adopting", "Consideration of Bylaw 2074.", [{ id: 8267, text: "Agreed to consider adopting." }])],
  ...over,
});

describe("pageChanges", () => {
  it("reports only the entries the run acted on, never another editor's change made meanwhile", () => {
    const after = page({ entries: [entry("agenda-3174", "First readings", "Someone else rewrote this."), page().entries[1],
      entry("agenda-4204", "Council agrees to consider adopting", "Council adopted Bylaw 2074.", [{ id: 8267, text: "Agreed to consider adopting." }])] });
    const changes = pageChanges(page(), after, new Set(["agenda-4204"]));
    expect(changes).toEqual([{ key: "agenda-4204", field: "description", kind: "changed", before: "Consideration of Bylaw 2074.", after: "Council adopted Bylaw 2074." }]);
  });

  it("leaves the summary out unless the run rewrote it, and tells summary from status", () => {
    const after = page({ summary: "The bylaw closes part of Strandlund Avenue.", status: "Adopted June 6, 2022." });
    expect(pageChanges(page(), after, new Set(["agenda-4204"]))).toEqual([]);
    expect(pageChanges(page(), after, new Set([null])).map((c) => [c.field, c.before, c.after])).toEqual([
      ["summary", "The bylaw would close part of Strandlund Avenue.", "The bylaw closes part of Strandlund Avenue."],
      ["status", "Council agreed to consider adopting the bylaw June 6, 2022.", "Adopted June 6, 2022."],
    ]);
  });

  it("places a removed entry before the next entry still on the page, in page order", () => {
    const after = page({ entries: [page().entries[2]] });
    const changes = pageChanges(page(), after, new Set(["agenda-3174", "agenda-9", "agenda-4204"]));
    expect(changes.map((c) => [c.key, c.kind, c.nextKey])).toEqual([["agenda-3174", "removed", "agenda-4204"], ["agenda-9", "removed", "agenda-4204"]]);
    // The last entry removed has nothing after it.
    const last = pageChanges(page(), page({ entries: page().entries.slice(0, 2) }), new Set(["agenda-4204"]));
    expect(last).toMatchObject([{ key: "agenda-4204", kind: "removed", nextKey: null, before: "Council agrees to consider adopting" }]);
  });

  it("says why an entry was left alone, but not when another action did change it", () => {
    const why = new Map<string | null, string>([["agenda-3174", "No verified record evidence."], ["agenda-4204", "No verified record evidence."]]);
    const after = page({ entries: [page().entries[0], page().entries[1], entry("agenda-4204", "Council adopts the bylaw", "Consideration of Bylaw 2074.", [{ id: 8267, text: "Agreed to consider adopting." }])] });
    const changes = pageChanges(page(), after, new Set(["agenda-3174", "agenda-4204"]), why);
    expect(changes.map((c) => [c.key, c.kind, c.field, c.note])).toEqual([
      ["agenda-3174", "not_changed", "entry", "No verified record evidence."],
      ["agenda-4204", "changed", "headline", undefined],
    ]);
  });

  it("matches a decision by its motion, and carries the record behind the flag", () => {
    const after = page({ entries: [page().entries[0], page().entries[1],
      entry("agenda-4204", "Council agrees to consider adopting", "Consideration of Bylaw 2074.", [{ id: 8267, text: "Adopted Road Closure Bylaw No. 2074." }])] });
    expect(pageChanges(page(), after, new Set(["agenda-4204"]), new Map(), new Map([["agenda-4204", "section:51"]]))).toEqual([
      { key: "agenda-4204", field: "decision", id: 8267, kind: "changed", before: "Agreed to consider adopting.", after: "Adopted Road Closure Bylaw No. 2074.", ref: "section:51" }]);
  });

  it("shows an entry the run added", () => {
    const after = page({ entries: [...page().entries, entry("mention-77", "Road closure adopted", "Council adopted the bylaw.")] });
    expect(pageChanges(page(), after, new Set(["mention-77"]))).toMatchObject([{ key: "mention-77", kind: "added", after: "Road closure adopted" }]);
  });
});

describe("diffParts", () => {
  const show = (before: string, after: string) => diffParts(before, after).map((p) => (p.kind === "same" ? p.text : `${p.kind === "gone" ? "-" : "+"}[${p.text}]`)).join(" ");
  it("gives one run of text with the replaced words just before their replacement", () => {
    expect(show("Council agreed to consider adopting the road closure bylaw June 6, 2022.", "Council adopted the road closure bylaw June 6, 2022."))
      .toBe("Council -[agreed to consider adopting] +[adopted] the road closure bylaw June 6, 2022.");
  });
  it("keeps separate edits separate, and marks nothing in equal text or everything in new text", () => {
    expect(show("The bylaw would close the road and remove its designation.", "The bylaw closes the road and removes its designation."))
      .toBe("The bylaw -[would close] +[closes] the road and -[remove] +[removes] its designation.");
    expect(show("Adopted June 6.", "Adopted June 6.")).toBe("Adopted June 6.");
    expect(show("", "Adopted June 6.")).toBe("+[Adopted June 6.]");
  });
});

it("reads the summary and the status line under its label from the rendered topic", () => {
  const html = `<h1>Road closure</h1><p id="topic-summary" class="mt-4">The bylaw would close 47m2 of Strandlund&nbsp;Avenue.</p>` +
    `<div id="topic-status" class="mt-4"><p class="text-xs">Status</p><p class="mt-0.5">Council agreed to consider <!-- -->adopting it.</p></div><p>Reference: BYLAW NO. 2074</p>`;
  expect(topicText(html)).toEqual({ summary: "The bylaw would close 47m2 of Strandlund Avenue.", status: "Council agreed to consider adopting it." });
  expect(topicText("<main><h1>No topic here</h1></main>")).toEqual({ summary: null, status: null });
  // A glossary link inside the sentence adds no space: the text must match what the browser shows, or the page
  // reports the agent's own wording as "edited again since the fix".
  const linked = `<p id="topic-summary">Council gave the bylaw <a class="underline" href="/how-council-works#readings">third reading</a>.<br/>It is not final.</p>` +
    `<div id="topic-status"><p>Status</p><p><a href="/how-council-works#adoption" data-state="closed">Adopted</a>: Council adopted the bylaw on April 19, 2022.</p></div>`;
  expect(topicText(linked)).toEqual({ summary: "Council gave the bylaw third reading. It is not final.", status: "Adopted: Council adopted the bylaw on April 19, 2022." });
});

it("sums a run up in one line", () => {
  const c = (kind: any) => ({ key: "a", field: "entry" as const, kind, before: null, after: null });
  expect(changesSummary([c("changed"), c("added"), c("removed"), c("not_changed")])).toBe("2 changed, 1 removed, 1 not changed");
  expect(changesSummary([c("not_changed")])).toBe("1 not changed");
});
