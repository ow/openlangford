import { createElement as h, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createMemoryRouter, RouterProvider } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { AgendaCard } from "../../app/components/agenda-card";
import { TimelineStep } from "../../app/components/matter/timeline-step";
import { AgendaOverview } from "../../app/components/meeting/AgendaOverview";
import { isMeetingTimeExtension } from "../../app/lib/motion-utils";
import { outcomeOf } from "../../app/lib/timeline-story";
import type { AgendaItem, Motion } from "../../app/lib/types";

const extension: Motion = {
  id: 9426,
  meeting_id: 883,
  agenda_item_id: 12919,
  result: "DEFEATED",
  text_content: "THAT Committee extend the meeting to 11:00 pm: or end of business.",
  plain_english_summary: "Rejected extending the meeting until 11 p.m. or the end of business.",
  yes_votes: 0,
  no_votes: 0,
  abstain_votes: 0,
  absent_votes: 0,
  created_at: "2024-04-22",
};

const bylaw: Motion = {
  ...extension,
  id: 1,
  text_content: "That Council adopt Bylaw No. 1926.",
  plain_english_summary: "Adopt Bylaw No. 1926.",
  result: "CARRIED",
};

const item: AgendaItem = {
  id: 12919,
  matter_id: 3330,
  meeting_id: 883,
  item_order: "6.2",
  title: "Bylaw No. 1926 Omnibus Amendments to Subdivision and Servicing Bylaw No. 1000",
  plain_english_summary: "The committee postponed its consideration of proposed retaining-wall, slope, and bridge rules until its next available meeting.",
  created_at: "2024-04-22",
  motions: [extension],
  is_consent_agenda: false,
  is_controversial: false,
};

const html = (element: ReactElement) => renderToStaticMarkup(h(RouterProvider, {
  router: createMemoryRouter([{ path: "/", element }]),
}));

function overview(motions: Motion[]) {
  return html(h(AgendaOverview, {
    items: [{ ...item, motions }],
    expandedItemId: item.id,
    meetingId: item.meeting_id,
    onItemClick: vi.fn(),
    onWatchVideo: vi.fn(),
  }));
}

describe("meeting-hours extension", () => {
  it.each([
    extension.text_content,
    "That the Committee of the Whole extend the meeting until midnight.",
    "That Council extend the regular meeting by 30 minutes.",
    "That Council extend this meeting until end of business.",
  ])("recognizes the strict scheduling motion: %s", (text_content) => {
    expect(isMeetingTimeExtension({ text_content })).toBe(true);
  });

  it.each([
    "That Council extend the temporary use permit until 11 p.m.",
    "That Council extend the meeting-room rental contract by one hour.",
    "That Council extend the meeting to 11 p.m. and adopt Bylaw No. 1926.",
    "That Council extend the meeting until",
    bylaw.text_content,
  ])("does not classify a different or combined action: %s", (text_content) => {
    expect(isMeetingTimeExtension({ text_content })).toBe(false);
    expect(outcomeOf([{ text_content, result: "DEFEATED" }])?.label).toBe("Defeated");
  });

  it("does not infer postponement from a failed extension or passage from a carried extension", () => {
    expect(outcomeOf([extension])).toBeNull();
    expect(outcomeOf([{ ...extension, result: "CARRIED" }])).toBeNull();
    expect(outcomeOf([extension, bylaw])?.label).toBe("Passed");
  });

  it("keeps the meeting agenda's real motion and result, without a defeat badge on the item", () => {
    const view = overview([extension]);
    expect(view.split("</button>", 1)[0]).not.toContain("Defeated");
    expect(view).toContain(extension.text_content);
    expect(view).toContain(">Failed<");
  });

  it("keeps the agenda header's badge for a real decision alongside a meeting extension", () => {
    expect(overview([extension, bylaw]).split("</button>", 1)[0]).toContain(">Carried<");
    expect(overview([{ ...bylaw, result: "DEFEATED" }]).split("</button>", 1)[0]).toContain(">Defeated<");
  });

  it("uses the main result in the meeting header and leaves both motion cards intact", () => {
    const delay = { ...extension, text_content: "That Council direct staff to bring Bylaw No. 1926 to the following Council meeting." };
    const view = overview([bylaw, delay]);
    expect(view.split("</button>", 1)[0]).toContain(">Carried<");
    expect(view).toContain(">Failed<");
    expect(view).toContain(delay.text_content);
    expect(overview([bylaw, { ...delay, text_content: "That Council reject the request." }])).toContain(">Mixed votes<");
    for (const text_content of ["That Council adjourn the meeting.", "That Council refer the item to staff."]) {
      expect(overview([{ ...bylaw, text_content }]).split("</button>", 1)[0]).toContain(">Carried<");
    }
  });

  it("shows the December 8 Foundry nominations as mixed votes, not a defeat", () => {
    const nomination = (who: string) => "THAT Council delegate Mayor Young and Councillor " + who + " to the Foundry Leadership Advisory Circle term ending December 2030.";
    const votes = [
      { ...bylaw, id: 9622, result: "WITHDRAWN", text_content: nomination("Hobbs") },
      { ...bylaw, id: 9623, result: "DEFEATED", text_content: nomination("Harder") },
      { ...bylaw, id: 9624, result: "CARRIED", text_content: nomination("Hobbs") },
    ];
    expect(overview(votes).split("</button>", 1)[0]).toContain(">Mixed votes<");
    expect(overview(votes.reverse()).split("</button>", 1)[0]).toContain(">Mixed votes<");
    expect(overview([bylaw, { ...votes[1], text_content: "That Council refer this bylaw to a public hearing.", result: "CARRIED" }]).split("</button>", 1)[0]).toContain(">Carried<");
  });

  it("does not promote the motion's result to the explorer agenda header", () => {
    const view = html(h(AgendaCard, { item, isExpanded: true, onToggle: vi.fn(), resolveSpeakerName: () => "" }));
    expect(view.split("</button>", 1)[0]).not.toContain(">Defeated<");
    expect(view).toContain(">Defeated<");
    expect(view).toContain(extension.text_content);
  });

  it("does not label a carried extension as adoption even at the final bylaw stage", () => {
    const view = html(h(TimelineStep, {
      item: { ...item, motions: [{ ...extension, result: "CARRIED" }] },
      docs: [],
      chosenStage: "adopted",
    }));
    expect(view).not.toContain(">Adopted<");
    expect(view).toContain(">Passed<");
    expect(view).toContain("Procedural motion:");
  });

  it("shows the defeat only beside the procedural motion on a topic timeline", () => {
    const view = html(h(TimelineStep, { item, docs: [] }));
    expect(view.split("</h4>", 2)[0]).not.toContain(">Defeated<");
    expect(view).toContain(">Defeated<");
    expect(view).toContain("Procedural motion:");
    expect(view).toContain(extension.plain_english_summary);
    expect(view).toContain(item.plain_english_summary);
  });
});
