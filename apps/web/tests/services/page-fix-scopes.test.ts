import { describe, expect, it } from "vitest";
import { approvalScopes, STATUS_PLAN_ACTIONS } from "../../app/services/page-fix.server";
import type { PageFlag } from "../../app/lib/page-review-types";

const flag = (over: Partial<PageFlag>): PageFlag => ({ key: null, problem: "page_issue", reason: "r", excerpt: "e", verdict: "agree", ...over });
const status = flag({ source: "investigation", finding: "stale_status" });
const superseded = flag({ source: "investigation", finding: "superseded_detail" });
const missing = flag({ source: "investigation", finding: "missing_outcome" });
const reader = flag({ key: "agenda-21", problem: "generic_text" });
const wholePage = flag({});
// A finding of the investigation about one entry is fixed like a flag of the check: it names what it is about.
const otherSubject = flag({ key: "agenda-12", source: "investigation", finding: "different_subject" });

describe("what each approval in a Fix run covers", () => {
  it("keeps the investigation's page findings to themselves when nothing else was agreed", () => {
    expect(approvalScopes([status, missing], null, 0)).toMatchObject({ status: [status], missing: [missing], ordinary: [], findingsOnly: true, mixed: false });
    expect(approvalScopes([missing], "  ", 0)).toMatchObject({ findingsOnly: true, mixed: false });
    expect(approvalScopes([], null, 0)).toMatchObject({ findingsOnly: false, mixed: false });
  });

  it("plans a status finding apart as soon as a note, a flag of the check or a found entry is agreed with it", () => {
    for (const [agreed, note, found] of [[[status, reader], null, 0], [[status], "Tidy the March entry.", 0], [[superseded], null, 1],
      [[status, wholePage], null, 0], [[status, otherSubject, missing], null, 0]] as const)
      expect(approvalScopes([...agreed], note, found)).toMatchObject({ findingsOnly: false, mixed: true });
    expect(approvalScopes([status, reader, wholePage, otherSubject, missing], null, 0)).toMatchObject({ status: [status], missing: [missing], ordinary: [reader, wholePage, otherSubject] });
  });

  it("has nothing to plan apart when no status finding was agreed: a missing decision is the program's, the rest the ordinary plan's", () => {
    expect(approvalScopes([missing, reader], "A note.", 0)).toMatchObject({ status: [], missing: [missing], ordinary: [reader], findingsOnly: false, mixed: false });
  });

  it("lets a status finding's plan rewrite the summary, answer, or decline, and nothing that touches the timeline", () => {
    expect(STATUS_PLAN_ACTIONS).toEqual(["rewrite_summary", "no_change", "cannot_fix"]);
  });
});
