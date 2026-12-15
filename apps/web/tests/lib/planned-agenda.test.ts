import { describe, expect, it } from "vitest";
import { agendaItemCopy, findAgendaTopicMention } from "../../app/lib/agenda-item-copy";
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

it("drops a repeated lead without losing supporting context, in any script", () => {
  const summary = "La ville a ajouté 1 535 logements.";
  const details = "Le rapport compte aussi 63 démolitions.";
  expect(agendaItemCopy({ title: "Logement", plain_english_summary: summary,
    description: "La ville a ajoute\u0301 1 535 logements\n\n" + details }, true, true).description).toBe(details);
  expect(agendaItemCopy({ title: "住房", plain_english_summary: "新建了六套住房。",
    description: "新建了六套住房。\n\n市议会将公布报告。" }, true, true).description).toBe("市议会将公布报告。");
  const different = "Le montant est de 1,25.";
  expect(agendaItemCopy({ title: "Budget", plain_english_summary: "Le montant est de 1.25.",
    description: different }, true, true).description).toBe(different);
});

it("links the exact in-sentence phrase, preserving the writer's casing and punctuation", () => {
  expect(findAgendaTopicMention("Council adopted the City of Langford's Housing Strategy as presented.", "Housing strategy")).toEqual({
    before: "Council adopted the City of Langford's ", text: "Housing Strategy", after: " as presented.",
  });
  expect(findAgendaTopicMention("Council adopted Children’s Plan.", "Children's plan")?.text).toBe("Children’s Plan");
  expect(findAgendaTopicMention("Council adopted Plan (A).", "Plan (A)")?.text).toBe("Plan (A)");
  expect(findAgendaTopicMention("Council adopted the housing strategybook.", "Housing strategy")).toBeNull();
  expect(findAgendaTopicMention("No related words", "Housing strategy")).toBeNull();
});
