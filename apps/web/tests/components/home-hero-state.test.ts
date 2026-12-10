import { expect, it } from "vitest";
import { daysBetween, firstSentence, formatStartTime, heroState, type HeroDecision } from "../../app/lib/home-hero";

it("takes the first sentence without breaking on abbreviations", () => {
  expect(firstSentence("Council backed the plan. Staff will report back.")).toBe("Council backed the plan.");
  expect(firstSentence("The fixed 7 p.m. start would end. Residents raised concerns.")).toBe("The fixed 7 p.m. start would end.");
  expect(firstSentence("Dr. Lee presented the report. Council received it.")).toBe("Dr. Lee presented the report.");
  expect(firstSentence("One sentence only")).toBe("One sentence only");
});

it("formats calendar times and day gaps", () => {
  expect(formatStartTime("17:30")).toBe("5:30 pm");
  expect(formatStartTime("09:00")).toBe("9:00 am");
  expect(formatStartTime("12:15")).toBe("12:15 pm");
  expect(formatStartTime(null)).toBeNull();
  expect(daysBetween("2026-11-24", "2026-12-01")).toBe(7);
  expect(daysBetween("2026-12-01", "2026-12-01")).toBe(0);
});


const olderDecision: HeroDecision = { id: 1, summary: "Routine correspondence", result: "Carried", meetingId: 11,
  meetingDate: "2026-11-24", meetingTitle: "Regular Council Meeting", yesCount: 4, noCount: 0, isDivided: false };
const latest = { id: 12, slug: "newest-meeting", title: "Regular Council Meeting", meeting_date: "2026-12-08" };

it("leads with ranked recording outcomes, not stale voted motions or the agenda preview", () => {
  const state = heroState({
    today: "2026-12-09", decisions: [olderDecision], upcoming: [],
    latestMeeting: { ...latest, summary: "Council will consider the contract", recordingOutcomes: [
      { itemId: 100, title: "Council closed the procurement", text: "Council directed staff to close the procurement. A repeal was requested." },
      { itemId: 101, title: "Affordable homes", text: "Council approved the grant." },
    ] },
  });
  expect(state.lately.awaitingMinutes).toBe(true);
  expect(state.lately.stories).toEqual([
    { text: "Council closed the procurement", short: true, deck: "Council directed staff to close the procurement.",
      href: "/meetings/newest-meeting#recording-outcome-100", key: "recording-100" },
    { text: "Affordable homes", short: true, deck: "Council approved the grant.",
      href: "/meetings/newest-meeting#recording-outcome-101", key: "recording-101" },
  ]);
});

it("prefers official highlights to motion database order when minutes exist", () => {
  const state = heroState({ today: "2026-12-09", decisions: [{ ...olderDecision, meetingDate: latest.meeting_date }],
    latestMeeting: { ...latest, highlights: { bullets: ["Council approved a housing grant."],
      links: [[{ text: "housing grant", agenda_item_id: 22 }]] } },
    upcoming: [{ id: 20, title: "Another meeting", meeting_date: "2026-12-15", has_agenda: true,
      summary: "- One agenda item\n- Another agenda item" }],
  });
  expect(state.lately.awaitingMinutes).toBe(false);
  expect(state.lately.stories[0]).toMatchObject({ text: "Council approved a housing grant.", href: "/meetings/newest-meeting#item-22" });
  expect(state.agendaLeads).toBe(false);
});
