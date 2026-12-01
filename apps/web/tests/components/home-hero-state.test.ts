import { expect, it } from "vitest";
import { daysBetween, firstSentence, formatStartTime } from "../../app/lib/home-hero";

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
