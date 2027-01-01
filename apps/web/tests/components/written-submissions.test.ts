// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it } from "vitest";
import { WrittenSubmissions } from "../../app/components/meeting/participation-list";
import type { WrittenParticipation } from "../../app/lib/written";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});
const letters = Array.from({ length: 5 }, (_, i) => ({
  who: `Writer ${i + 1}`, position: "supports", topic: "Housing", point: "Requested a change.",
}));
const documents = [
  { document_id: 100, extracted_document_id: 10, letters: letters.slice(0, 2) },
  { document_id: 100, extracted_document_id: 11, letters: letters.slice(2, 4) },
  { document_id: 101, extracted_document_id: 12, letters: letters.slice(4) },
];
async function render(written: WrittenParticipation, documentHref?: (id: number) => string) {
  await act(async () => root.render(h(MemoryRouter, null, h(WrittenSubmissions, { written, documentHref }))));
}

it("discloses only the remaining letters; sources follow each letter and use extracted document IDs", async () => {
  await render({ documents }, (id) => `/documents/${id}`);
  const button = host.querySelector("button")!;
  const list = document.getElementById(button.getAttribute("aria-controls")!)!;
  const links = () => [...list.querySelectorAll<HTMLAnchorElement>("a")];
  expect(list.querySelectorAll("li")).toHaveLength(4);
  expect(button.textContent).toBe("Show 1 more letter");
  expect(button.getAttribute("aria-expanded")).toBe("false");
  expect(links().map((a) => a.getAttribute("href"))).toEqual(["/documents/10", "/documents/10", "/documents/11", "/documents/11"]);
  expect(links()[1].getAttribute("aria-label")).toContain("Writer 2 (2 submissions in this document)");
  expect(links()[1].querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
  expect(host.textContent).not.toContain("Read the letters");
  await act(async () => button.click());
  expect(button.textContent).toBe("Show fewer letters");
  expect(button.getAttribute("aria-expanded")).toBe("true");
  expect(list.querySelectorAll("li")).toHaveLength(5);
  expect(links()[4].getAttribute("href")).toBe("/documents/12");
  expect(links()[4].getAttribute("aria-label")).not.toContain("2 submissions");
  await act(async () => button.click());
  expect(list.querySelectorAll("li")).toHaveLength(4);
});

it("keeps unlinked legacy letters and doesn't render a disclosure when none remain", async () => {
  await render({ letters: letters.slice(0, 2) }, (id) => `/documents/${id}`);
  expect(host.querySelectorAll("li")).toHaveLength(2);
  expect(host.querySelector("a")).toBeNull();
  expect(host.querySelector("button")).toBeNull();
});
