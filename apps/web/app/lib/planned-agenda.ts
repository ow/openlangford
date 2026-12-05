import { agendaItemCopy } from "./agenda-item-copy";
import type { HighlightPoint } from "./meeting-summary";
import type { AgendaItem } from "./types";

/** The preview links only to real, same-meeting rows. Never guess a link for AI-written prose. */
export function plannedAgendaPoints(items: AgendaItem[]): HighlightPoint[] {
  return items.flatMap((item) => {
    if (item.category === "Procedural" || item.is_consent_agenda) return [];
    const { summary, description } = agendaItemCopy(item, true);
    const text = summary || description;
    if (!text) return [];
    return [{ text, links: [{ text, agenda_item_id: item.id }] }];
  });
}

export function agendaSourceLinks(value: unknown): { title: string; url: string }[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((source) => {
    if (typeof source?.title !== "string" || !source.title.trim() ||
        typeof source.url !== "string" ||
        !/^https:\/\/[a-z0-9-]+\.escribemeetings\.com\/filestream\.ashx\?DocumentId=\d+$/i.test(source.url)) return [];
    return [{ title: source.title, url: source.url }];
  });
}
