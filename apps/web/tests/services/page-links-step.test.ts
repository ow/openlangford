import { describe, expect, it } from "vitest";
import { citedStep, linkCitedStep, proposeSteps } from "../../app/services/page-links.server";
import type { PageFlag } from "../../app/lib/page-review-types";

const bylaws = `10.3 Bylaw No. 4011 (12 Cedar Lane)
MOVED BY: COUNCILLOR ALDER
SECONDED: COUNCILLOR BIRCH
That Council adopt Bylaw No. 4011.
CARRIED
10.4 Bylaw No. 4027 (30 Cedar Lane)
MOVED BY: COUNCILLOR BIRCH
SECONDED: COUNCILLOR CEDAR
THAT Council adopt Bylaw No. 4027.
CARRIED`;
// A vote the minutes record and the motions table does not: the heading is as the City's minutes print one, and the
// vote after it has its row.
const permit = "That Council issue Temporary Use Permit No. TUP11-0005 for a skateboarding school at 109-937 Dunford Avenue for a period of twelve months.";
const planning = (first = "a) TUP11-0005 \u2013 109-937 Dunford Avenue") => `8. PLANNING AND ZONING
${first}
MOVED BY: COUNCILLOR ALDER
SECONDED: COUNCILLOR BIRCH
${permit}
CARRIED.
b) DP11-0042 \u2013 2780 Cedar Parkway
MOVED BY: COUNCILLOR BIRCH
SECONDED: COUNCILLOR CEDAR
That Council issue Development Permit No. DP11-0042.
CARRIED.`;

/** The tables the step link reads and writes, in memory, with the query shapes it uses. */
function db(links: any[] = []) {
  const t: Record<string, any[]> = {
    matters: [{ id: 101, municipality_id: 1, title: "Rockland Road rezoning (Bylaw No. 3011)", identifier: "Bylaw 3011" }, { id: 202, municipality_id: 1, title: "Correspondence", identifier: null },
      { id: 301, municipality_id: 1, title: "Cedar Lane townhouses", identifier: "Bylaw 4027" }, { id: 302, municipality_id: 1, title: "Harvest Fair funding", identifier: "1770-01" },
      { id: 401, municipality_id: 1, title: "Temporary use permit for a skateboarding school", identifier: "TUP11-0005" }],
    agenda_items: [
      { id: 21, meeting_id: 2, title: "Bylaw No. 3011 (Third Reading)", matter_id: 101, meetings: { municipality_id: 1, meeting_date: "2022-03-01" } },
      { id: 3802, meeting_id: 9, title: "Bylaws for adoption\nBylaw No. 3011", matter_id: null, meetings: { municipality_id: 1, meeting_date: "2022-04-19" } },
      { id: 3803, meeting_id: 9, title: "Correspondence: Bylaw No. 3027", matter_id: 202, meetings: { municipality_id: 1, meeting_date: "2022-04-19" } },
      { id: 9000, meeting_id: 90, title: "Another town's item", matter_id: null, meetings: { municipality_id: 2, meeting_date: "2022-04-19" } },
      // One meeting whose minutes print a whole heading as one section: two bylaws adopted one after the other, each
      // under its own agenda item, and two items that carried a motion in the same words.
      { id: 4101, meeting_id: 12, title: "Bylaw No. 4011: 12 Cedar Lane (ADOPTION)", matter_id: null, meetings: { municipality_id: 1, meeting_date: "2022-05-17" } },
      { id: 4102, meeting_id: 12, title: "Bylaw No. 4027: 30 Cedar Lane (ADOPTION)", matter_id: null, meetings: { municipality_id: 1, meeting_date: "2022-05-17" } },
      { id: 4103, meeting_id: 12, title: "Parks report", matter_id: null, meetings: { municipality_id: 1, meeting_date: "2022-05-17" } },
      { id: 4104, meeting_id: 12, title: "Roads report", matter_id: null, meetings: { municipality_id: 1, meeting_date: "2022-05-17" } },
      { id: 4105, meeting_id: 12, title: "Bylaw No. 402 housekeeping", matter_id: null, meetings: { municipality_id: 1, meeting_date: "2022-05-17" } },
      { id: 5101, meeting_id: 13, item_order: "8.", title: "PLANNING AND ZONING", matter_id: null, meetings: { municipality_id: 1, meeting_date: "2012-01-16" } },
      { id: 5102, meeting_id: 13, item_order: "8.a", title: "TUP11-0005 \u2013 109-937 Dunford Avenue", matter_id: 401, meetings: { municipality_id: 1, meeting_date: "2012-01-16" } },
      { id: 5103, meeting_id: 13, item_order: "8.b", title: "DP11-0042 - 2780 Cedar Parkway", matter_id: null, meetings: { municipality_id: 1, meeting_date: "2012-01-16" } },
    ],
    motions: [
      { id: 7, meeting_id: 9, agenda_item_id: 3802, text_content: "That Council adopt Bylaw No. 3011.", result: "CARRIED" },
      { id: 8, meeting_id: 9, agenda_item_id: 3802, text_content: "That Council adopt Bylaw No. 3027.", result: "CARRIED" },
      { id: 41, meeting_id: 12, agenda_item_id: 4101, text_content: "That Council adopt Bylaw No. 4011.", result: "CARRIED" },
      { id: 42, meeting_id: 12, agenda_item_id: 4102, text_content: "THAT Council adopt Bylaw No. 4027.", result: "CARRIED" },
      { id: 43, meeting_id: 12, agenda_item_id: 4103, text_content: "That Council receive the report.", result: "CARRIED" },
      { id: 44, meeting_id: 12, agenda_item_id: 4104, text_content: "That Council receive the report.", result: "CARRIED" },
      { id: 45, meeting_id: 12, agenda_item_id: 4105, text_content: "That Council adopt Bylaw No. 402.", result: "CARRIED" },
      { id: 51, meeting_id: 13, agenda_item_id: 5103, text_content: "That Council issue Development Permit No. DP11-0042.", result: "CARRIED" },
    ],
    document_sections: [
      { id: 91, agenda_item_id: 3802, section_title: "9.2", section_text: "Bylaw No. 3011 was adopted on a motion that carried unanimously.", documents: { meeting_id: 9 } },
      { id: 92, agenda_item_id: null, section_title: "Minutes", section_text: "The meeting was called to order.", documents: { meeting_id: 9 } },
      { id: 95, agenda_item_id: null, section_title: "10. BYLAWS", section_text: bylaws, documents: { meeting_id: 12 } },
      // The same passage as the pipeline might file it: under the first item of the heading, which is the wrong one for the second vote.
      { id: 96, agenda_item_id: 4101, section_title: "10. BYLAWS", section_text: bylaws, documents: { meeting_id: 12 } },
      { id: 97, agenda_item_id: 4102, section_title: "10.4", section_text: "Staff confirmed the covenant was registered. Bylaw No. 4011 was adopted earlier in the meeting.", documents: { meeting_id: 12 } },
      { id: 98, agenda_item_id: null, section_title: "8. REPORTS", section_text: "8.1 Parks\nThat Council receive the report.\nCARRIED\n8.2 Roads\nThat Council receive the report.\nCARRIED", documents: { meeting_id: 12 } },
      { id: 40451, agenda_item_id: null, section_title: "Minutes", section_text: planning(), documents: { meeting_id: 13 } },
      // The same votes after an item that was only received, with no vote of its own between its heading and the next.
      { id: 40452, agenda_item_id: null, section_title: "Minutes", section_text: planning("a) DP11-0042 - 2780 Cedar Parkway\nReceived for information.\nb) TUP11-0005 \u2013 109-937 Dunford Avenue"), documents: { meeting_id: 13 } },
      { id: 40453, agenda_item_id: 5103, section_title: "Minutes", section_text: planning(), documents: { meeting_id: 13 } },
    ],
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
// As it quotes an item that carries no motion: the item's own heading line.
const letter = "Agenda item 3803: Correspondence: Bylaw No. 3027";
const shown = { item: 3802, date: "2022-04-19", label: "Discussed in another item", title: "Bylaws for adoption", quote: words,
  proof: "The cited record is this item, and the quote is its own motion." };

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
    for (const [ref, cited, passage, proof] of [
      ["motion:7", words + "\nRESULT: CARRIED", words, "The cited motion is recorded under this item."],
      ["section:91", minutes, minutes, "The cited minutes passage is filed under this item, and no other item's motion is in it."],
      ["item:3802", "Agenda item 3802: Bylaws for adoption", null, "The cited record is this item."]] as const) {
      const { client } = db();
      expect((await citedStep(client, 101, ref, cited)).step).toEqual({ ...shown, quote: passage, proof });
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
    expect(await linkCitedStep(client, 101, "item:3803", letter, "u1", shown)).toMatchObject({ key: "mention-3803", added: false });
    expect(t.matter_links).toEqual([expect.objectContaining({ quote: "names it", review: null })]);
    expect(writes).toEqual([]);
  });

  it("shows a link an editor hid earlier again, as the entry now approved, and never files the item away from its topic", async () => {
    const { client, t } = db([{ id: 1, matter_id: 101, agenda_item_id: 3803, kind: "mention", hidden: true, quote: "names it", review: "removed", reviewed_by: "u0" }]);
    const { step } = await citedStep(client, 101, "item:3803", letter);
    expect(step).toEqual({ item: 3803, date: "2022-04-19", label: "Correspondence", title: "Correspondence: Bylaw No. 3027", quote: null, proof: "The cited record is this item." });
    expect(await linkCitedStep(client, 101, "item:3803", letter, "u1", step)).toMatchObject({ key: "mention-3803", added: true });
    expect(t.matter_links).toEqual([expect.objectContaining({ id: 1, hidden: false, quote: null, review: "accepted", reviewed_by: "u1" })]);
    expect(t.agenda_items.find((i) => i.id === 3803).matter_id).toBe(202);
  });

  it.each([
    ["a minutes section filed under no item that quotes no motion", "section:92", /filed under no agenda item, no motion row holds the quoted words .* left for a person/],
    ["a bylaw copy", "bylaw:8", /not an agenda item, a motion or a passage of minutes/],
    ["an item that does not exist", "item:4", /could not be found/],
    ["another municipality's item", "item:9000", /could not be found/],
    ["a malformed ref", "item:0", /not an agenda item, a motion or a passage of minutes/],
  ])("adds nothing for %s", async (_what, ref, why) => {
    const { client, t } = db();
    await expect(linkCitedStep(client, 101, ref, quote, "u1", shown)).rejects.toThrow(why);
    expect(t.matter_links).toEqual([]);
  });

  // The shape of real minutes: one section for the whole "Bylaws" heading, filed under no item, with each bylaw's
  // adoption under its own agenda item in the motions.
  describe("when the cited minutes hold the adjacent votes of several items", () => {
    const second = "THAT Council adopt Bylaw No. 4027.\nCARRIED";
    const entry = { item: 4102, date: "2022-05-17", label: "Discussed in another item", title: "Bylaw No. 4027: 30 Cedar Lane (ADOPTION)",
      quote: "THAT Council adopt Bylaw No. 4027.", proof: "The quoted minutes hold the motion recorded under this item (motion:42)." };

    it("adds the item whose motion the quote covers, whether the section is unfiled or filed under the neighbour", async () => {
      for (const ref of ["section:95", "section:96"]) {
        const { client, t, writes } = db();
        // The whole motion with its result, a part of it, and a quote that runs on from the mover's line.
        for (const cited of [second, "adopt Bylaw No. 4027.\nCARRIED", "SECONDED: COUNCILLOR CEDAR\nTHAT Council adopt Bylaw No. 4027."])
          expect(await citedStep(client, 301, ref, cited)).toEqual({ step: entry, onPage: null, link: null });
        // The vote before it is the other item's, on the same evidence, and never this one's: not even when the quote
        // of it runs on into the first words of this one's motion.
        for (const before of ["That Council adopt Bylaw No. 4011.\nCARRIED", "That Council adopt Bylaw No. 4011.\nCARRIED\n10.4 Bylaw No. 4027 (30 Cedar Lane)\nMOVED BY: COUNCILLOR BIRCH\nSECONDED: COUNCILLOR CEDAR\nTHAT Council"])
          expect((await citedStep(client, 301, ref, before)).step).toMatchObject({ item: 4101, quote: "That Council adopt Bylaw No. 4011." });
        expect(writes).toEqual([]);
        expect(await linkCitedStep(client, 301, ref, second, "u1", entry)).toEqual({ key: "mention-4102", title: entry.title, added: true });
        expect(t.matter_links).toEqual([expect.objectContaining({ matter_id: 301, agenda_item_id: 4102, quote: entry.quote, review: "accepted" })]);
      }
    });

    it("takes a quote over both votes as this topic's only when one of them names this topic's own bylaw", async () => {
      const both = "That Council adopt Bylaw No. 4011.\nCARRIED\n10.4 Bylaw No. 4027 (30 Cedar Lane)\nMOVED BY: COUNCILLOR BIRCH\nSECONDED: COUNCILLOR CEDAR\nTHAT Council adopt Bylaw No. 4027.";
      const { client } = db();
      expect((await citedStep(client, 301, "section:95", both)).step).toEqual(entry);
      // A topic that neither bylaw is named by (a grants file, say) gets neither.
      await expect(citedStep(client, 302, "section:95", both)).rejects.toThrow(/covers the motions of 2 agenda items .* left for a person/);
      // Two items that carried a motion in the same words: the words alone do not say which.
      await expect(citedStep(client, 302, "section:98", "That Council receive the report.\nCARRIED")).rejects.toThrow(/covers the motions of 2 agenda items/);
    });

    it("leaves it for a person when the quote touches no motion and the filing is all there is to go on", async () => {
      const { client } = db();
      const prose = "10.4 Bylaw No. 4027 (30 Cedar Lane)\nMOVED BY: COUNCILLOR BIRCH";
      await expect(citedStep(client, 301, "section:95", prose)).rejects.toThrow(/filed under no agenda item/);
      // Filed under the first item of the heading, but the section holds the other item's motion too.
      await expect(citedStep(client, 301, "section:96", prose)).rejects.toThrow(/also holds another agenda item's motion/);
      // Filed under an item whose own title and motions name another bylaw than the quote does.
      await expect(citedStep(client, 301, "section:97", "Bylaw No. 4011 was adopted earlier in the meeting.")).rejects.toThrow(/name Bylaw 4011, which the item this record is filed under does not/);
      expect((await citedStep(client, 301, "section:97", "Staff confirmed the covenant was registered.")).step).toMatchObject({ item: 4102, proof: expect.stringContaining("filed under this item") });
    });

    it("never adds another item at Fix than the one approved, whatever the records say by then", async () => {
      // The motion moved to the neighbouring item; reworded, so the quote no longer covers any motion; re-filed.
      for (const [change, why] of [
        [(t: any) => { t.motions.find((m: any) => m.id === 42).agenda_item_id = 4101; }, /different entry from the one that was approved/],
        // The item is still the one the minutes name, but no longer for the reason the editor was shown.
        [(t: any) => { t.motions.find((m: any) => m.id === 42).text_content = "THAT Council rescind third reading of Bylaw No. 4027."; }, /different entry from the one that was approved/],
        [(t: any) => { t.agenda_items.find((i: any) => i.id === 4102).title = "Bylaw No. 4027: 30 Cedar Lane (RESCINDED)"; }, /different entry/],
      ] as const) {
        const { client, t, writes } = db();
        change(t);
        await expect(linkCitedStep(client, 301, "section:95", second, "u1", entry)).rejects.toThrow(why);
        expect(writes).toEqual([]);
      }
      // Filing the section under the neighbour afterwards changes nothing: the filing was never the proof.
      const { client, t } = db();
      t.document_sections.find((s: any) => s.id === 95).agenda_item_id = 4101;
      expect(await linkCitedStep(client, 301, "section:95", second, "u1", entry)).toMatchObject({ key: "mention-4102", added: true });
    });
  });

  // A vote the minutes record under the item's own heading, where the motions table has no row for that item.
  describe("when no motion row records the quoted vote", () => {
    const vote = permit + "\nCARRIED.";
    const heading = "The minutes print this item's heading over the quoted motion. None of the meeting's motion rows holds these words.";

    it("takes the item from the heading the minutes print over the motion, and sees that it is already on the timeline", async () => {
      const { client, writes } = db();
      expect(await citedStep(client, 401, "section:40451", vote)).toEqual({ onPage: "agenda-5102", link: null,
        step: { item: 5102, date: "2012-01-16", label: expect.any(String), title: "TUP11-0005 \u2013 109-937 Dunford Avenue", quote: permit, proof: heading } });
      // On a topic that does not hold the item it is the entry to add; the vote after it, which has its row, is never this one.
      expect((await citedStep(client, 302, "section:40451", vote)).onPage).toBeNull();
      expect((await citedStep(client, 401, "section:40451", "That Council issue Development Permit No. DP11-0042.\nCARRIED.")).step).toMatchObject({ item: 5103, proof: expect.stringContaining("motion:51") });
      expect(writes).toEqual([]);
    });

    it("takes it from a file number only this item carries when its title is worded differently from the heading", async () => {
      const { client, t } = db();
      t.agenda_items.find((i: any) => i.id === 5102).title = "Temporary Use Permit TUP 11-0005: skateboarding school";
      expect((await citedStep(client, 401, "section:40451", vote)).step).toMatchObject({ item: 5102, quote: permit,
        proof: "The quoted minutes name TUP 11-0005, which only this item at the meeting is about. None of the meeting's motion rows holds these words." });
      // A second item carrying the same file number: the number no longer says which.
      t.agenda_items.find((i: any) => i.id === 5101).title = "Public notice: TUP11-0005";
      await expect(citedStep(client, 401, "section:40451", vote)).rejects.toThrow(/name no one agenda item, so which item to add is left for a person/);
    });

    it("leaves it for a person when the minutes name two items before the motion, or another item than the filing", async () => {
      const { client } = db();
      await expect(citedStep(client, 401, "section:40452", vote)).rejects.toThrow(/name 2 agenda items and no motion row holds these words/);
      await expect(citedStep(client, 401, "section:40453", vote)).rejects.toThrow(/name another agenda item than the one this passage is filed under/);
      // Words that are no motion (the heading alone) prove nothing about an item.
      await expect(citedStep(client, 401, "section:40451", "a) TUP11-0005 \u2013 109-937 Dunford Avenue")).rejects.toThrow(/left for a person/);
    });
  });

  it("puts the entry on a missing-decision finding for the editor to approve, and on no other flag", async () => {
    const { client, writes } = db([{ id: 1, matter_id: 101, agenda_item_id: 3803, kind: "mention", hidden: false }]);
    const finding = (over: Partial<PageFlag>): PageFlag => ({ key: null, problem: "page_issue", reason: "r", excerpt: "e", verdict: null, source: "investigation",
      finding: "missing_outcome", research: { verdict: "supported", ref: "item:3802", quote, verified: false, explanation: "" }, ...over });
    const out = await proposeSteps(client, 101, [
      finding({}), finding({ finding: "stale_status" }), finding({ research: { verdict: "supported", ref: "section:92", quote, verified: false, explanation: "" } }),
      finding({ research: { verdict: "supported", ref: "item:3803", quote: letter, verified: false, explanation: "" } }), finding({ source: undefined }),
    ]);
    expect(out.map((f) => [f.step ?? null, f.noStep ?? null])).toEqual([
      [shown, null], [null, null], [null, "The cited minutes passage is filed under no agenda item, no motion row holds the quoted words and the minutes around them name no one agenda item, so which item to add is left for a person."],
      [null, "The cited item is already an entry on this topic's timeline, so there is nothing to add."], [null, null],
    ]);
    expect(writes).toEqual([]);
  });
});
