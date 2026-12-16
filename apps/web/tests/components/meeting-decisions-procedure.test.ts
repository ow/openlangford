// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { MemoryRouter } from "react-router";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { MeetingDecisions } from "../../app/components/meeting/MeetingDecisions";
import type { AgendaItem, Motion } from "../../app/lib/types";

const extension: Motion = {
  id: 1,
  meeting_id: 2,
  agenda_item_id: 3,
  text_content: "THAT Committee extend the meeting to 11:00 pm: or end of business.",
  result: "DEFEATED",
  yes_votes: 0,
  no_votes: 0,
  abstain_votes: 0,
  absent_votes: 0,
  created_at: "2024-04-22",
};
const rejectedPermit: Motion = {
  ...extension,
  id: 2,
  text_content: "That Council extend the temporary use permit.",
};
const item: AgendaItem = {
  id: 3,
  meeting_id: 2,
  item_order: "6.2",
  matter_id: 4,
  title: "Development applications",
  is_consent_agenda: false,
  is_controversial: false,
  created_at: "2024-04-22",
  motions: [extension, rejectedPermit],
};

it("excludes a defeated hours extension from substantive counts but retains its vote in procedure", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(h(MemoryRouter, null, h(MeetingDecisions, { agendaItems: [item] }))));
    expect(host.textContent).toContain("1 decision");
    expect(host.textContent).toContain("1 defeated");
    expect(host.textContent).toContain(rejectedPermit.text_content);
    expect(host.textContent).not.toContain(extension.text_content);
    const toggle = host.querySelector("button[aria-expanded]")!;
    expect(toggle.textContent).toBe("Show 1 procedural motion");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    await act(async () => (toggle as HTMLButtonElement).click());
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(host.textContent).toContain(extension.text_content);
    const proceduralRow = [...host.querySelectorAll("li")].find((el) => el.textContent?.includes(extension.text_content))!;
    expect(proceduralRow.querySelector('[aria-label="Defeated"]')).not.toBeNull();
    expect(host.textContent).toContain("1 defeated");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
