import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ProposedEntry } from "~/components/admin/investigation-panel";

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

it("shows the editor the exact entry a missing-decision finding adds, and that nothing else changes", () => {
  const html = renderToStaticMarkup(h(ProposedEntry, { flag: {
    step: { item: 3802, date: "2022-04-19", label: "Discussed in another item", title: "Bylaws for adoption", quote: "That Council adopt Bylaw No. 3011." } } }));
  expect(html).toContain('data-proposed-entry="shown"');
  expect(text(html)).toBe("The entry Fix adds to the timeline if you agree Apr 19, 2022 · Discussed in another item Bylaws for adoption “That Council adopt Bylaw No. 3011.” "
    + "Only this entry. The summary and status change only if you also agree with a status finding.");
});

it("says so when Fix can add no entry, and shows nothing for other flags", () => {
  const none = renderToStaticMarkup(h(ProposedEntry, { flag: { noStep: "The cited record is not filed under an agenda item, so there is no entry to add." } }));
  expect(text(none)).toBe("Fix cannot add this entry. The cited record is not filed under an agenda item, so there is no entry to add. Add it by hand.");
  expect(renderToStaticMarkup(h(ProposedEntry, { flag: {} }))).toBe("");
});
