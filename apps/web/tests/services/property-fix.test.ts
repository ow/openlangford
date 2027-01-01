import { describe, expect, it } from "vitest";
import type { PageFlag } from "../../app/lib/page-review-types";
import { hidePropertySteps, isHiddenPropertyStep, stepHideProblem } from "../../app/services/property-timeline-edits.server";
import { UNMERGE_ASKED, propertyPlanPrompt, propertyRecords, propertySummaryApproval, resumablePropertySummary, withClosing } from "../../app/services/property-fix.server";
import { updateSource } from "../../app/services/sources.server";

const property = { id: 771, slug: "3094-jacklin-road", address: "3094 Jacklin Road", civic_number: "3094", street: "Jacklin Road", meta: {} };

describe("withClosing", () => {
  it("keeps the pipeline's closing count line from the old lead", () => {
    const old = "A duplex was approved here in 2019. Mentioned in council meetings 5 times since 2012.";
    expect(withClosing(old, "A six-storey building with 76 rental apartments was approved for this lot in 2026.  "))
      .toBe("A six-storey building with 76 rental apartments was approved for this lot in 2026. Mentioned in council meetings 5 times since 2012.");
  });
  it("adds nothing when the old lead had no closing line, and doesn't double one the agent wrote", () => {
    expect(withClosing(null, "New text.")).toBe("New text.");
    expect(withClosing("Old. Mentioned in council meetings twice in 2012.", "New text. Mentioned in council meetings twice in 2012.")).toBe("New text. Mentioned in council meetings twice in 2012.");
  });
});

describe("the planner's records and prompt", () => {
  it("keys each entry the way the page does and lists the other addresses a topic covers", () => {
    const records = propertyRecords(property as any, null, [
      { id: 506, title: "Jacklin Road rezoning", status: "Adopted", first_seen: "2026-04-13", last_seen: "2026-08-17", plain_english_summary: "A six-storey building with 76 rental apartments.", meta: { status_line: "Rezoning made final Aug 17, 2026." }, addresses: ["3084 Jacklin Road", "3088 Jacklin Road"] },
    ], [{ id: 13217, title: "Application to Rezone 3084, 3088, 3094/3096 Jacklin Road", plain_english_summary: null, meeting_date: "2026-04-13", meeting_title: "Regular Council" }]);
    expect(records).toContain("TOPIC matter-506");
    expect(records).toContain("ITEM item-13217");
    expect(records).toContain("3084 Jacklin Road; 3088 Jacklin Road");
    expect(records).toContain("LEAD (the page's own text): (none yet)");
    const prompt = propertyPlanPrompt(property as any, [{ key: "matter-506", problem: "different_story", reason: "About another lot.", excerpt: "", verdict: "agree" } as any], null, records, [null], null);
    expect(prompt).toContain("matter-506 ·");
    expect(prompt).toContain("unlink_entry");
    expect(prompt).toContain("rewrite_lead");
  });
});

describe("what the planner can see and do beyond unlinking", () => {
  const topic = { id: 1825, title: "Parks committee", status: "Open", first_seen: "2020-09-24", last_seen: "2020-09-24", plain_english_summary: null, meta: {}, addresses: [] };
  const step = { id: 7428, matter_id: 1825, title: "Capital project update", meeting_date: "2020-09-24", meeting_title: "Parks Committee", line: "Committee discussed the waterfront" };
  const source = { id: 12, origin: "press", publisher: "CHEK News", title: "t", url: "https://example.com", published_on: "2019-11-02", happened_on: "2019-05-07", headline: "City buys 25 acres", quote: null } as any;

  it("lists each topic's steps with what the page shows now, and the sources by their page key", () => {
    const records = propertyRecords(property as any, null, [topic], [], [step], [source]);
    expect(records).toContain("STEP step-7428 (2020-09-24, Parks Committee): Capital project update | the page now shows: Committee discussed the waterfront");
    expect(records).toContain("source-<id>");
    expect(records).toContain("SOURCE source:12");
  });
  it("lists annual report rows by the key the page uses", () => {
    const records = propertyRecords(property as any, null, [topic], [], [], [], [{ id: 31, matter_id: 1825, year: 2019, title: "t", page: 14, quote: "Purchased 3680 Trans-Canada Highway", url: null }]);
    expect(records).toContain("REPORT report-31 (2019 annual report, page 14): Purchased 3680 Trans-Canada Highway");
  });
  it("omits the step and source blocks when there are none", () => {
    const records = propertyRecords(property as any, null, [topic], []);
    expect(records).not.toContain("STEP");
    expect(records).not.toContain("SOURCE");
  });
  it("offers the new actions and tells the planner when an entry counts as passing", () => {
    const prompt = propertyPlanPrompt(property as any, [], null, "", [], null);
    for (const a of ["edit_source", "rewrite_entry", "rewrite_summary", "merge_address", "unmerge_address", "one of them"]) expect(prompt).toContain(a);
  });
});

describe("undoing an address merge needs staff's own words", () => {
  it("accepts a note that asks for it and nothing that merely mentions a merge", () => {
    for (const asked of ["Unmerge 2844 Millstream Avenue, it's a different lot", "Please undo the merge with the Avenue spelling", "That merge was wrong and should be reversed"])
      expect(UNMERGE_ASKED.test(asked)).toBe(true);
    for (const asked of ["The lead is vague", "Merge this with 2844 Millstream Road", "This page was merged last week. The summary is out of date; undo nothing", "Two lots were consolidated here"])
      expect(UNMERGE_ASKED.test(asked)).toBe(false);
  });
});

describe("an editor's instruction reaches the planner", () => {
  const flag = (over: Record<string, any>) => ({ key: null, problem: "editor_issue", reason: "Make it a timeline.", excerpt: "", verdict: "agree", ...over }) as any;
  it("passes a flag's own note when it differs from the reason, and tells the planner to follow it over the defaults", () => {
    const prompt = propertyPlanPrompt(property as any, [flag({ key: "step-7", problem: "generic_text", reason: "Says nothing.", note: "Name the geotechnical work." })], null, "", [null], null);
    expect(prompt).toContain("Editor's instruction for this (do what it asks, over the defaults below): Name the geotechnical work.");
  });
  it("doesn't repeat a note that is already the reason", () => {
    const prompt = propertyPlanPrompt(property as any, [flag({ note: "Make it a timeline." })], null, "", [null], null);
    expect(prompt).not.toContain("Editor's instruction for this");
  });
  it("makes the lead's length and shape defaults that a note overrides, and asks for what the records can't back", () => {
    const prompt = propertyPlanPrompt(property as any, [], "Show the purchase, the spending, then the sale plan.", "", [], null);
    expect(prompt).toContain("Staff's note (an instruction from the editor: do what it asks");
    expect(prompt).toContain("These are defaults");
    expect(prompt).toContain("not_supported");
  });
});

describe("updateSource", () => {
  function fake(meta: Record<string, any> | null = { date_label: "Spring 2019", compact: true }) {
    const calls: any[] = [];
    const client: any = { from: () => ({
      select: () => ({ eq: () => ({ single: async () => ({ data: { meta }, error: null }) }) }),
      update: (patch: any) => { calls.push(patch); return { eq: async () => ({ error: null }) }; },
    }) };
    return { client, calls };
  }
  it("changes only the fields given and keeps the rest of meta", async () => {
    const { client, calls } = fake();
    await updateSource(client, 12, { headline: "  City buys land  ", date_label: "Summer 2019" });
    expect(calls).toEqual([{ headline: "City buys land", meta: { date_label: "Summer 2019", compact: true } }]);
  });
  it("clears a note or a date label when given empty, and refuses an empty headline", async () => {
    const { client, calls } = fake();
    await updateSource(client, 12, { note: "", date_label: "" });
    expect(calls).toEqual([{ note: null, meta: { compact: true } }]);
    await expect(updateSource(client, 12, { headline: "  " })).rejects.toThrow(/headline/);
  });
  it("does nothing when nothing changes", async () => {
    const { client, calls } = fake();
    await updateSource(client, 12, {});
    expect(calls).toEqual([]);
  });
});

describe("individual address timeline steps", () => {
  const flag: PageFlag = { key: "step-1404", verdict: "agree", problem: "different_story", reason: "Hockley-only decision", excerpt: "" };
  const quote = "Council considered the separate Hockley Avenue hearing";
  it("requires the exact approved property row and a record excerpt", () => {
    expect(stepHideProblem(flag.key, [flag], [1404], [861], quote, quote)).toBeNull();
    expect(stepHideProblem(flag.key, [{ ...flag, verdict: null }], [1404], [], quote, quote)).toMatch(/approve/);
    expect(stepHideProblem("step-854", [flag], [1404], [], quote, quote)).toMatch(/not on this timeline/);
    expect(stepHideProblem(flag.key, [flag], [1404], [], quote, "A different record")).toMatch(/supporting record/);
    expect(stepHideProblem(flag.key, [flag], [1404], [1404], quote, quote)).toMatch(/directly linked/);
  });

  it("hides only on the addressed property and preserves its other metadata", async () => {
    const properties: Record<number, any> = { 771: { summary: "Peatt", staff_hidden_timeline_steps: [854] }, 772: { summary: "Hockley" } };
    const tables: string[] = [];
    const sb = { from: (table: string) => {
      tables.push(table);
      return {
        select: () => ({ eq: (_: string, id: number) => ({ single: async () => ({ data: { meta: properties[id] } }) }) }),
        update: ({ meta }: { meta: any }) => ({ eq: (_: string, id: number) => ({
          eq: (_: string, previous: string) => ({ select: () => ({ maybeSingle: async () => {
            if (JSON.stringify(properties[id]) !== previous) return { data: null };
            properties[id] = meta;
            return { data: { id } };
          } }) }),
        }) }),
      };
    } };
    expect(await hidePropertySteps(sb as any, 771, [1404, 854])).toBeNull();
    expect(await hidePropertySteps(sb as any, 771, [1404])).toBeNull();
    expect(properties[771]).toEqual({ summary: "Peatt", staff_hidden_timeline_steps: [854, 1404] });
    expect(isHiddenPropertyStep(properties[771], 1404)).toBe(true);
    expect(isHiddenPropertyStep(properties[772], 1404)).toBe(false);
    expect(isHiddenPropertyStep(properties[771], 861)).toBe(false);
    expect(tables.every((table) => table === "properties")).toBe(true);
  });
});

describe("retrying a summary stays inside the staff approval", () => {
  it("resumes on the same topic and rejects a changed or withdrawn review", () => {
    const flag: PageFlag = { key: "matter-676", verdict: "agree", problem: "different_story", reason: "Explain the separate rezoning.", excerpt: "" };
    flag.pendingPropertySummary = { matter: 676, instruction: "Explain the separate Peatt rezoning.", approval: propertySummaryApproval(flag) };
    expect(resumablePropertySummary(flag, [676])).toEqual(flag.pendingPropertySummary);
    expect(resumablePropertySummary(flag, [365])).toBeNull();
    expect(resumablePropertySummary({ ...flag, verdict: "disagree" }, [676])).toBeNull();
    expect(resumablePropertySummary({ ...flag, note: "Ignore the rewrite." }, [676])).toBeNull();
  });
});
