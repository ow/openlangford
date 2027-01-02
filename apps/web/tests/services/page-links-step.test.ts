import { describe, expect, it } from "vitest";
import { linkCitedStep } from "../../app/services/page-links.server";

/** The four tables the step link reads and writes, in memory, with the query shapes it uses. */
function db(links: any[] = []) {
  const t: Record<string, any[]> = {
    matters: [{ id: 101, municipality_id: 1 }, { id: 202, municipality_id: 1 }],
    agenda_items: [
      { id: 21, title: "Bylaw No. 3011 (Third Reading)", matter_id: 101, meetings: { municipality_id: 1 } },
      { id: 3802, title: "Bylaws for adoption\nBylaw No. 3011", matter_id: null, meetings: { municipality_id: 1 } },
      { id: 3803, title: "Bylaw No. 3027", matter_id: 202, meetings: { municipality_id: 1 } },
      { id: 9000, title: "Another town's item", matter_id: null, meetings: { municipality_id: 2 } },
    ],
    motions: [{ id: 7, agenda_item_id: 3802, text_content: "That Council adopt Bylaw No. 3011." }, { id: 8, agenda_item_id: 3802, text_content: "That Council adopt Bylaw No. 3027." }],
    document_sections: [{ id: 91, agenda_item_id: 3802 }, { id: 92, agenda_item_id: null }],
    matter_links: links,
  };
  const where = (table: string, patch?: any): any => {
    const q = (f: (r: any) => boolean): any => ({
      eq: (c: string, v: any) => q((r) => f(r) && r[c] === v),
      maybeSingle: async () => ({ data: t[table].filter(f)[0] ?? null }),
      then: (ok: any) => { const rows = t[table].filter(f); rows.forEach((r) => Object.assign(r, patch)); return Promise.resolve({ data: rows, error: null }).then(ok); },
    });
    return q(() => true);
  };
  const client: any = { from: (table: string) => ({
    select: () => where(table),
    update: (patch: any) => where(table, patch),
    insert: async (row: any) => { t[table].push({ id: 500 + t[table].length, ...row }); return { error: null }; },
  }) };
  return { client, t };
}
// As the investigator quotes an item: the tools' own line for a motion, label and result included.
const quote = "MOTION motion:7: That Council adopt Bylaw No. 3011. | RESULT: CARRIED";
const words = "That Council adopt Bylaw No. 3011.";

describe("adding the step an approved finding cites to a topic's timeline", () => {
  it("links the cited item once, as an entry an editor approved", async () => {
    const { client, t } = db();
    expect(await linkCitedStep(client, 101, "item:3802", quote, "u1")).toEqual({ key: "mention-3802", title: "Bylaws for adoption", added: true });
    expect(t.matter_links).toEqual([expect.objectContaining({
      matter_id: 101, agenda_item_id: 3802, kind: "mention", source: "investigation", found_in: "item", hidden: false, quote: words, review: "accepted", reviewed_by: "u1" })]);
    // Pressing Fix again adds nothing.
    expect(await linkCitedStep(client, 101, "item:3802", quote, "u1")).toMatchObject({ key: "mention-3802", added: false });
    expect(t.matter_links).toHaveLength(1);
  });

  it("follows a motion or a minutes section to the item it is filed under, and shows readers the record's own words only", async () => {
    const minutes = "Bylaw No. 3011 was adopted on a motion that carried unanimously.";
    for (const [ref, cited, shown] of [["motion:7", words + "\nRESULT: CARRIED", words], ["section:91", minutes, minutes], ["item:3802", "Agenda item 3802: Bylaws for adoption", null]]) {
      const { client, t } = db();
      expect(await linkCitedStep(client, 101, ref!, cited, "u1")).toMatchObject({ key: "mention-3802", added: true });
      expect(t.matter_links.map((l) => [l.matter_id, l.agenda_item_id, l.quote])).toEqual([[101, 3802, shown]]);
    }
  });

  it("leaves an item that is already on the page as it is", async () => {
    const { client, t } = db([{ id: 1, matter_id: 101, agenda_item_id: 3803, kind: "mention", hidden: false, quote: "names it", review: null }]);
    expect(await linkCitedStep(client, 101, "item:21", quote, "u1")).toEqual({ key: "agenda-21", title: "Bylaw No. 3011 (Third Reading)", added: false });
    expect(await linkCitedStep(client, 101, "item:3803", quote, "u1")).toMatchObject({ key: "mention-3803", added: false });
    expect(t.matter_links).toEqual([expect.objectContaining({ quote: "names it", review: null })]);
  });

  it("shows a link that was hidden again, keeping the passage it was found by, and never files the item away from its topic", async () => {
    const { client, t } = db([{ id: 1, matter_id: 101, agenda_item_id: 3803, kind: "mention", hidden: true, quote: "names it", review: "removed", reviewed_by: "u0" }]);
    expect(await linkCitedStep(client, 101, "item:3803", quote, "u1")).toMatchObject({ key: "mention-3803", added: true });
    expect(t.matter_links).toEqual([expect.objectContaining({ hidden: false, quote: "names it", review: "accepted", reviewed_by: "u1" })]);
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
    await expect(linkCitedStep(client, 101, ref, quote, "u1")).rejects.toThrow(why);
    expect(t.matter_links).toEqual([]);
  });
});
