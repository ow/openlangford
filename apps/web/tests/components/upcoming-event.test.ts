import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { CalendarProvenance } from "../../app/components/calendar-provenance";
import { ProvenanceBadges } from "../../app/components/meeting/ProvenanceBadges";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IncomingCouncilSection } from "../../app/components/home/incoming-council-section";
import { MeetingYearHeatmap } from "../../app/components/meeting-year-heatmap";
import { MeetingCard } from "../../app/components/meeting-card";
import { HomeHero } from "../../app/components/home/home-hero";

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-10-20T16:00:00Z")); });
afterEach(() => vi.useRealTimers());

it("lists inauguration as the next event without implying a regular council meeting", () => {
  const html = renderToStaticMarkup(h(MemoryRouter, null,
    h(HomeHero, { shortName: "Langford", today: "2026-10-20", decisions: [], upcoming: [
      { id: 1, title: "Inauguration", meeting_date: "2026-11-02" },
      { id: 2, title: "Regular Council", meeting_date: "2026-11-23" },
    ] }),
  ));
  expect(html).toContain("Up next");
  expect(html).toContain("Inauguration");
  expect(html).toContain("Monday");
  expect(html).toContain("Agenda not yet published");
  expect(html).not.toContain("Next meeting");
});

const decision = {
  id: 1, summary: "Adopted development charges to help pay for future parks and parkland.",
  result: "CARRIED", meetingId: 9, meetingDate: "2026-10-05", meetingTitle: "Regular Council",
  yesCount: 5, noCount: 0, voteCoverage: "reconstructed_complete", isDivided: false,
};
const renderHero = (props: Record<string, unknown>) =>
  renderToStaticMarkup(h(MemoryRouter, null, h(HomeHero, { shortName: "Langford", today: "2026-10-20", decisions: [], upcoming: [], ...props } as any)));

it("leads with the decision headline and falls back to the summary", () => {
  const withHeadline = renderHero({ decisions: [{ ...decision, headline: "Developers to pay toward future parks" }] });
  expect(withHeadline).toContain("Developers to pay toward future parks");
  expect(withHeadline).not.toContain("Adopted development charges");
  expect(withHeadline).toContain("Passed 5–0");
  expect(renderHero({ decisions: [{ ...decision, headline: null }] })).toContain("Adopted development charges");
});

const agendaMeeting = {
  id: 3, title: "Regular Council", meeting_date: "2026-11-24", start_time: "17:30", has_agenda: true,
  summary: "- A draft bylaw would change when Council meets. It also covers recordings.\n- Staff propose seeking $77,230 for emergency support.",
};

it("leads with a posted agenda and moves decisions to the side", () => {
  const html = renderHero({ today: "2026-11-24", decisions: [decision], upcoming: [agendaMeeting, { id: 4, title: "Special Council", meeting_date: "2026-12-01" }] });
  expect(html).toContain("On the agenda tonight");
  expect(html).toContain("Nov 24 · 5:30 pm");
  expect(html).toContain("A draft bylaw would change when Council meets.");
  expect(html).not.toContain("It also covers recordings.");
  expect(html).toContain("Read the agenda");
  expect(html).toContain("Decided lately");
  expect(html).toContain("Coming up");
  expect(html).toContain("Agenda posted");
  expect(html).toContain("Agenda not yet published");
  expect(html).not.toContain("No other upcoming meeting listings");
  expect(html).not.toContain("Up next");
  const alone = renderHero({ today: "2026-11-24", decisions: [decision], upcoming: [agendaMeeting] });
  expect(alone).toContain("No other upcoming meeting listings yet.");

});

it("keeps a meeting that just happened in the lead while the next agenda is days away", () => {
  const html = renderHero({ today: "2026-11-19", decisions: [{ ...decision, meetingDate: "2026-11-18" }], upcoming: [agendaMeeting] });
  expect(html).toContain("Up next");
  expect(html).toContain("On the agenda");
  expect(html).toContain("Staff propose seeking $77,230 for emergency support.");
  expect(html).not.toContain("On the agenda for");
});

it("leads with a newer meeting's summary when its decisions are not in yet", () => {
  const html = renderHero({ today: "2026-12-01", decisions: [decision], latestMeeting: {
    id: 5, slug: "2026-11-24-regular-council", title: "Regular Council", meeting_date: "2026-11-24",
    summary: "- Council backed a regional grant application. It was approval to apply.",
  }, upcoming: [{ id: 6, title: "Special Council", meeting_date: "2026-12-01", start_time: "17:30", has_agenda: false }], alertsHref: "/signup" });
  expect(html).toContain("From the November 24 meeting");
  expect(html).toContain("Council backed a regional grant application.");
  expect(html).not.toContain("Adopted development charges");
  expect(html).toContain("Tonight · 5:30 pm");
  expect(html).toContain("Get agenda alerts by email");
});

it("uses a point's short headline, with its sentence beneath, only while the point is unchanged", () => {
  const headlines = { version: "1", points: [
    { text: "A draft bylaw would change when Council meets. It also covers recordings.", headline: "Meeting times could change" },
    { text: "An older wording of the grant point.", headline: "Stale headline" },
  ] };
  const html = renderHero({ today: "2026-11-24", decisions: [decision], upcoming: [{ ...agendaMeeting, headlines }] });
  expect(html).toContain("Meeting times could change");
  expect(html).toContain("A draft bylaw would change when Council meets. It also covers recordings.");
  expect(html).toContain("Staff propose seeking $77,230 for emergency support.");
  expect(html).not.toContain("Stale headline");
});

it("does not give a one-line agenda the big type", () => {
  const html = renderHero({ today: "2026-11-17", decisions: [decision], upcoming: [
    { id: 7, title: "Special Council", meeting_date: "2026-11-17", has_agenda: true, summary: "- Scheduled a closed session." },
  ] });
  expect(html).toContain("Up next");
  expect(html).toContain("Scheduled a closed session.");
});


it("calls the November 2 incoming-council event Inauguration", () => {
  const html = renderToStaticMarkup(h(MemoryRouter, null,
    h(IncomingCouncilSection, { council: {
      termId: 2, startDate: "2026-11-02", preliminary: false, members: [],
    } }),
  ));
  expect(html).toContain("Inauguration is scheduled for November 2, 2026.");
  expect(html).not.toMatch(/inaugural meeting|first council meeting/i);
});

const calendarEvent = {
  id: 1, title: "Inauguration", type: "Inauguration", calendar_source_id: 7,
  meeting_date: "2026-11-02", agendaPreview: [], meta: { calendar: {
    source_url: "https://langford.ca/meetings/", verified_at: "2026-10-20T16:00:00Z", start_time: null,
  } },
};

it.each([MeetingCard])("keeps concise schedule metadata inside the card with separate accessible source and event links", Component => {
  const html = renderToStaticMarkup(h(MemoryRouter, null,
    h(Component as any, { meeting: calendarEvent }),
  ));
  expect(html).toMatch(/<article\b[\s\S]*Time and agenda not yet published[\s\S]*<\/article>/);
  expect(html).toMatch(/<a[^>]*href="https:\/\/langford.ca\/meetings\/"[^>]*aria-label="Scheduled — official source[^"]*"[^>]*>Scheduled<\/a>/);
  expect(html).not.toContain("Schedule checked");
  expect(html).not.toContain(">Official source<");
  expect(html).not.toContain("Agenda not yet available");
  expect(html).not.toMatch(/<a\b[^>]*>(?:(?!<\/a>)[\s\S])*<a\b/);
});

it.each([
  [null, true, "Time not yet published"],
  ["19:00", false, "Agenda not yet published"],
  ["19:00", true, "19:00 (Langford time)"],
])("only names missing details for time %s and agenda %s", (start_time, has_agenda, label) => {
  const html = renderToStaticMarkup(h(CalendarProvenance, {meeting: {
    ...calendarEvent, has_agenda, meta: { calendar: {...calendarEvent.meta.calendar, start_time} },
  }}));
  expect(html).toContain(label);
  expect(html).not.toContain("Time and agenda not yet published");
  if (start_time) expect(html).not.toContain("Time not yet published");
  if (has_agenda) expect(html).not.toContain("Agenda not yet published");
});


it.each([
  ["Planned", "Scheduled date passed; occurrence unconfirmed"],
  ["Cancelled", "Cancelled"],
])("keeps past calendar-only %s events truthful without internal sync diagnostics", (status, label) => {
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-04T16:00:00Z"));
  try {
    const html = renderToStaticMarkup(h(CalendarProvenance, {meeting: {
      calendar_source_id:7, meeting_date:"2026-11-02",status,
      meta:{calendar:{source_url:"https://langford.ca/meetings/",verified_at:"2026-10-20T16:00:00Z",start_time:null}},
    }}));
    expect(html).toContain(label);
    expect(html).not.toContain("Schedule checked");
    expect(html).not.toContain("Schedule check overdue");
    expect(html).not.toContain("Agenda not yet published");
    expect(html).not.toMatch(/Completed|Processing/);
  } finally { vi.useRealTimers(); }
});


it("keeps monthly chart stats accessible but excludes them from Google snippets", () => {
  const html = renderToStaticMarkup(h(MemoryRouter, null, h(MeetingYearHeatmap, {
    year: 2026, meetings: [calendarEvent as any], statsMap: {},
  })));
  expect(html).toMatch(/<div class="sr-only" data-nosnippet="">[\s\S]*Meetings per month in/);
  expect(html).toContain("agenda item");
});

it.each([
  "https://langford.ca/wp-content/uploads/2026/12/2027-Council-Year-Calendar.pdf",
  "https://pub-langford.escribemeetings.com/meetingscalendarview.aspx",
])("shows schedule-only detail provenance without claiming no sources (%s)", (source_url) => {
  const meeting = {...calendarEvent, has_agenda: false, meta: {calendar: {...calendarEvent.meta.calendar, source_url, start_time: "18:00"}}};
  const badges = renderToStaticMarkup(h(ProvenanceBadges, {meeting: meeting as any}));
  const note = renderToStaticMarkup(h(CalendarProvenance, {meeting, detail: true}));
  expect(badges).toBe("");
  expect(note).toContain("Official schedule");
  expect(note).toContain(`href="${source_url}"`);
  expect(note).toContain("Scheduled");
  expect(note).toContain("Agenda not yet published");
});

it("retains document badges and existing calendar note after agenda publication", () => {
  const meeting = {...calendarEvent, has_agenda: true, agenda_url: "https://langford.ca/agenda.pdf"};
  const badges = renderToStaticMarkup(h(ProvenanceBadges, {meeting: meeting as any}));
  const note = renderToStaticMarkup(h(CalendarProvenance, {meeting, detail: true}));
  expect(badges).toContain("Agenda");
  expect(badges).toContain("https://langford.ca/agenda.pdf");
  expect(note).toContain("Official calendar");
  expect(note).not.toContain("Agenda not yet published");
});

it("does not hide missing provenance for an invalid schedule source", () => {
  const meeting = {...calendarEvent, has_agenda: false, meta: {calendar: {...calendarEvent.meta.calendar, source_url: "https://example.invalid/agenda"}}};
  expect(renderToStaticMarkup(h(ProvenanceBadges, {meeting: meeting as any}))).toContain("No sources available");
  expect(renderToStaticMarkup(h(CalendarProvenance, {meeting, detail: true}))).toBe("");
});
