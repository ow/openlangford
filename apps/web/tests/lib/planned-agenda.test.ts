import { describe, expect, it } from "vitest";
import { agendaItemCopy } from "../../app/lib/agenda-item-copy";
import { publicAgendaItemMeta } from "../../app/lib/meeting-payload";
import { plannedAgendaPoints } from "../../app/lib/planned-agenda";
import type { AgendaItem } from "../../app/lib/types";

function item(id: number, data: Partial<AgendaItem>) {
  return { id, title: "Collection", ...data } as AgendaItem;
}

describe("upcoming meeting summaries", () => {
  it("links each substantive summary to its own agenda row", () => {
    const text = "Staff propose a unified garbage collection service.";
    expect(plannedAgendaPoints([
      item(1, { category: "Procedural", plain_english_summary: "Call to order" }),
      item(2, { plain_english_summary: text }),
      item(3, {}),
    ])).toEqual([{ text, links: [{ text, agenda_item_id: 2 }] }]);
  });

  it("keeps useful supporting detail without repeating the summary", () => {
    const row = item(2, {
      plain_english_summary: "Staff propose meetings at 6 p.m.",
      description: "The first one would be on January 12.",
    });
    expect(agendaItemCopy(row, true, true)).toMatchObject({ summary: row.plain_english_summary, description: row.description });
    expect(agendaItemCopy({ ...row, description: row.plain_english_summary }, true, true).description).toBeNull();
    expect(agendaItemCopy(row, true).description).toBeNull();
    expect(agendaItemCopy(row, false, true).description).toBeNull();
  });

  it("exposes only official public attachment URLs in the public payload", () => {
    const valid = { title: "Staff report", url: "https://pub-langford.escribemeetings.com/filestream.ashx?DocumentId=123" };
    expect(publicAgendaItemMeta({ agenda_sources: [{ ...valid, private: true }, { ...valid, url: "https://evil.test/filestream.ashx?DocumentId=123" }], private_stamp: true }))
      .toEqual({ agenda_sources: [valid] });
  });
});
