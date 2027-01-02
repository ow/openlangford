import { describe, expect, it } from "vitest";
import { citedStep, linkCitedStep, proposeSteps } from "../../app/services/page-links.server";
import type { PageFlag } from "../../app/lib/page-review-types";

/** The tables the step link reads and writes, in memory, with the query shapes it uses. */
function db(links: any[] = []) {
  const t: Record<string, any[]> = {
    matters: [{ id: 101, municipality_id: 1 }, { id: 202, municipality_id: 1 }],
    agenda_items: [
      { id: 21, title: "Bylaw No. 3011 (Third Reading)", matter_id: 101, meetings: { municipality_id: 1, meeting_date: "2022-03-01" } },
      { id: 3802, title: "Bylaws for adoption\nBylaw No. 3011", matter_id: null, meetings: { municipality_id: 1, meeting_date: "2022-04-19" } },
      { id: 3803, title: "Correspondence: Bylaw No. 3027", matter_id: 202, meetings: { municipality_id: 1, meeting_date: "2022-04-19" } },
      { id: 9000, title: "Another town's item", matter_id: null, meetings: { municipality_id: 2, meeting_date: "2022-04-19" } },
    ],
    motions: [{ id: 7, agenda_item_id: 3802, text_content: "That Council adopt Bylaw No. 3011." }, { id: 8, agenda_item_id: 3802, text_content: "That Council adopt Bylaw No. 3027." }],
    document_sections: [{ id: 91, agenda_item_id: 3802 }, { id: 92, agenda_item_id: null }],
    matter_links: links,
  };
  const writes: string[] = [];
  const where = (table: string, patch?: any): any => {
    const q = (f: (r: any) => boolean): any => ({
      eq: (c: string, v: any) => q((r) => f(r) && r[c] === v),
      maybeSingle: async () => ({ data: t[table].filter(f)[0] ?? null }),
      then: (ok: any) => { const rows = t[table].filter(f); if (patch) { writes.push("update " + table); rows.forEach((r) => Object.assign(r, patch)); } return Promise.resolve({ data: rows, error: null }).then(ok); },
    });
    return q(() => true);
  };
  const client: any = { from: (table: string) => ({
    select: () => where(table),
    update: (patch: any) => where(table, patch),
    insert: async (row: any) => { writes.push("insert " + table); t[table].push({ id: 500 + t[table].length, ...row }); return { error: null }; },
  }) };
  return { client, t, writes };
}
// As the investigator quotes an item: the tools' own line for a motion, label and result included.
const quote = "MOTION motion:7: That Council adopt Bylaw No. 3011. | RESULT: CARRIED";
const words = "That Council adopt Bylaw No. 3011.";
const shown = { item: 3802, date: "2022-04-19", label: "Discussed in another item", title: "Bylaws for adoption", quote: words };

describe("the timeline entry an approved finding adds", () => {
  it("is worked out from the cited record without writing anything, and is exactly what Fix then writes", async () => {
    const { client, t, writes } = db();
    expect(await citedStep(client, 101, "item:3802", quote)).toEqual({ step: shown, onPage: null, link: null });
    expect(writes).toEqual([]);
    expect(await linkCitedStep(client, 101, "item:3802", quote, "u1", shown)).toEqual({ key: "mention-3802", title: "Bylaws for adoption", added: true });
    expect(t.matter_links).toEqual([expect.objectContaining({
      matter_id: 101, agenda_item_id: 3802, kind: "mention", source: "investigation", found_in: "item", hidden: false, quote: words, review: "accepted", reviewed_by: "u1" })]);
    // Pressing Fix again adds nothing, and the item is not filed away from wherever it is.
    expect(await linkCitedStep(client, 101, "item:3802", quote, "u1", shown)).toMatchObject({ key: "mention-3802", added: false });
    expect(t.matter_links).toHaveLength(1);
    expect(writes).toEqual(["insert matter_links"]);
  });

  it("follows a motion or a minutes section to the item it is filed under, and shows readers the record's own words only", async () => {
    const minutes = "Bylaw No. 3011 was adopted on a motion that carried unanimously.";
    for (const [ref, cited, passage] of [["motion:7", words + "\nRESULT: CARRIED", words], ["section:91", minutes, minutes], ["item:3802", "Agenda item 3802: Bylaws for adoption", null]] as const) {
      const { client } = db();
      expect((await citedStep(client, 101, ref, cited)).step).toEqual({ ...shown, quote: passage });
    }
  });

  it("writes nothing without an entry that was shown for approval, or when the record now gives another entry", async () => {
    const { client, t, writes } = db();
    await expect(linkCitedStep(client, 101, "item:3802", quote, "u1", undefined)).rejects.toThrow(/no entry was shown for approval/);
    for (const other of [{ ...shown, item: 3803 }, { ...shown, title: "Bylaws" }, { ...shown, date: "2022-04-05" }, { ...shown, quote: "That Council adopt Bylaw No. 3027." }, { ...shown, label: "Correspondence" }])
      await expect(linkCitedStep(client, 101, "item:3802", quote, "u1", other)).rejects.toThrow(/different entry from the one that was approved/);
    // The neighbouring bylaw's motion sits in the same item: approving this one never shows that one.
    await expect(linkCitedStep(client, 101, "item:3802", "MOTION motion:8: That Council adopt Bylaw No. 3027. | RESULT: CARRIED", "u1", shown)).rejects.toThrow(/different entry/);
    expect(t.matter_links).toEqual([]);
    expect(writes).toEqual([]);
  });

  it("leaves an item that is already on the page as it is", async () => {
    const { client, t, writes } = db([{ id: 1, matter_id: 101, agenda_item_id: 3803, kind: "mention", hidden: false, quote: "names it", review: null }]);
    expect(await linkCitedStep(client, 101, "item:21", quote, "u1", shown)).toEqual({ key: "agenda-21", title: "Bylaw No. 3011 (Third Reading)", added: false });
    expect(await linkCitedStep(client, 101, "item:3803", quote, "u1", shown)).toMatchObject({ key: "mention-3803", added: false });
    expect(t.matter_links).toEqual([expect.objectContaining({ quote: "names it", review: null })]);
    expect(writes).toEqual([]);
  });

  it("shows a link an editor hid earlier again, as the entry now approved, and never files the item away from its topic", async () => {
    const { client, t } = db([{ id: 1, matter_id: 101, agenda_item_id: 3803, kind: "mention", hidden: true, quote: "names it", review: "removed", reviewed_by: "u0" }]);
    const { step } = await citedStep(client, 101, "item:3803", quote);
    expect(step).toEqual({ item: 3803, date: "2022-04-19", label: "Correspondence", title: "Correspondence: Bylaw No. 3027", quote: null });
    expect(await linkCitedStep(client, 101, "item:3803", quote, "u1", step)).toMatchObject({ key: "mention-3803", added: true });
    expect(t.matter_links).toEqual([expect.objectContaining({ id: 1, hidden: false, quote: null, review: "accepted", reviewed_by: "u1" })]);
    expect(t.agenda_items.find((i) => i.id === 3803).matter_id).toBe(202);
  });

  it.each([
    ["a minutes section filed under no item", "section:92", /not filed under an agenda item/],
    ["a bylaw copy", "bylaw:8", /not filed under an agenda item/],
    ["an item that does not exist", "item:4", /could not be found/],
    ["another municipality's item", "item:9000", /could not be found/],
    ["a malformed ref", "item:0", /not filed under an agenda item/],
  ])("adds nothing for %s", async (_what, ref, why) => {
    const { client, t } = db();
    await expect(linkCitedStep(client, 101, ref, quote, "u1", shown)).rejects.toThrow(why);
    expect(t.matter_links).toEqual([]);
  });

  it("puts the entry on a missing-decision finding for the editor to approve, and on no other flag", async () => {
    const { client, writes } = db([{ id: 1, matter_id: 101, agenda_item_id: 3803, kind: "mention", hidden: false }]);
    const finding = (over: Partial<PageFlag>): PageFlag => ({ key: null, problem: "page_issue", reason: "r", excerpt: "e", verdict: null, source: "investigation",
      finding: "missing_outcome", research: { verdict: "supported", ref: "item:3802", quote, verified: false, explanation: "" }, ...over });
    const out = await proposeSteps(client, 101, [
      finding({}), finding({ finding: "stale_status" }), finding({ research: { verdict: "supported", ref: "section:92", quote, verified: false, explanation: "" } }),
      finding({ research: { verdict: "supported", ref: "item:3803", quote, verified: false, explanation: "" } }), finding({ source: undefined }),
    ]);
    expect(out.map((f) => [f.step ?? null, f.noStep ?? null])).toEqual([
      [shown, null], [null, null], [null, "The cited record is not filed under an agenda item, so there is no entry to add."],
      [null, "The cited item is already an entry on this topic's timeline, so there is nothing to add."], [null, null],
    ]);
    expect(writes).toEqual([]);
  });
});
