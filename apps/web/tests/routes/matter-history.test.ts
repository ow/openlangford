import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { expect, it, vi } from "vitest";
// Account UI is outside this public chronology contract.
vi.mock("../../app/components/subscribe-button", () => ({ SubscribeButton: () => null }));
import MatterDetail from "../../app/routes/matter-detail";

it("labels earlier background with its owner while preserving the proceeding's own dates and deduplicating its items", () => {
  const proposal = { id: 208, slug: "parks-rates", title: "Parks rate proposal" };
  const current = { id: 6716, meeting_id: 394, title: "First reading", meetings: { slug: "2026-07-20-regular-council", meeting_date: "2026-07-20" }, motions: [] };
  const background = { id: 1369, meeting_id: 50, title: "Proposed Parks DCC Rates", plain_english_summary: "Consultant presented draft rates.", meetings: { slug: "2026-06-29-special-council", meeting_date: "2026-06-29" }, relatedMatter: proposal };
  const html = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(MatterDetail, { loaderData: {
    matter: { id: 1685, title: "Parks charges bylaw", slug: "parks-charges", status: "Active", agenda_items: [current], meta: {} },
    matterDocuments: [], matterEvidence: [], story: { related: [proposal], mentions: [], background: [background, { ...current, relatedMatter: proposal }] }, images: { lead: null, layout: null },
  } } as any)));
  const text = html.replace(/<[^>]*>/g, "");
  expect(text).toContain("Part of Parks rate proposal");
  expect(text).toContain("June 29, 2026");
  expect(text).toContain("First discussed Jul 2026");
  expect(text).not.toContain("First discussed Jun 2026");
  expect((text.match(/Part of Parks rate proposal/g) || [])).toHaveLength(1);
  expect(html).toContain('href="/matters/parks-rates"');
});

const scope = { id: 195, slug: "waste-management-contract-scope", title: "Municipal curbside waste collection" };
const recordingUrl = "https://video.isilive.ca/langford/lite_encoder_CM_2026-12-08-05-31.mp4";
const recordingPoint = {
  itemId: 13775,
  title: "Council closed the curbside collection procurement",
  text: "Council closed the procurement without awarding a contract and asked for a separate repeal bylaw.",
  seconds: 12099,
};
const wasteItem = {
  id: 13775, meeting_id: 991, title: "Municipal Waste Management Service",
  plain_english_summary: "Council will consider whether to close the procurement.", motions: [],
  meetings: { slug: "2026-12-08-regular-council", meeting_date: "2026-12-08", status: "Occurred", has_minutes: false },
  meta: { recording_recap: { recordingUrl, entries: [recordingPoint] } },
};
const adoption = {
  id: 6740, meeting_id: 982, title: "Solid Waste Collection Bylaw (Adoption)",
  plain_english_summary: "Council adopted Solid Waste Collection Bylaw 2299.", motions: [],
  meetings: { slug: "2026-10-05-regular-council", meeting_date: "2026-10-05", status: "Completed", has_minutes: true },
};

function renderWasteMatter({ related = false, hasMinutes = false, recordedItemId = 13775 } = {}) {
  const current = {
    ...wasteItem, meetings: { ...wasteItem.meetings, has_minutes: hasMinutes },
    meta: { recording_recap: { recordingUrl, entries: [{ ...recordingPoint, itemId: recordedItemId }] } },
  };
  return renderToStaticMarkup(createElement(MemoryRouter, null, createElement(MatterDetail, { loaderData: {
    matter: related ? {
      id: 1665, title: "Solid waste collection bylaw", slug: "residential-garbage-and-organics-collection",
      status: "Adopted", agenda_items: [adoption], meta: {},
    } : { ...scope, status: "Active", agenda_items: [current], meta: {} },
    matterDocuments: [], matterEvidence: [], today: "2026-12-09",
    story: { related: related ? [scope] : [], mentions: [], background: [{ ...current, relatedMatter: scope }] },
    images: { lead: null, layout: null },
  } } as any)));
}

it.each([false, true])("shows the existing recording outcome once, using the same source (related=%s)", related => {
  const html = renderWasteMatter({ related });
  expect(html.match(/Awaiting official minutes/g)).toHaveLength(1);
  expect(html.match(/Council closed the curbside collection procurement/g)).toHaveLength(1);
  expect(html).toContain(`href="${recordingUrl}#t=12099"`);
  expect(html).toContain('href="/meetings/2026-12-08-regular-council#item-13775"');
  expect(html).not.toContain("Council will consider");
  if (related) {
    expect(html).toContain('href="/matters/waste-management-contract-scope"');
    expect(html).toContain(">Solid Waste Collection Bylaw (Adoption)</h4>");
  }
});

it("does not show a borrowed provisional outcome once minutes exist or for the wrong agenda item", () => {
  for (const input of [{ hasMinutes: true }, { recordedItemId: 13776 }]) {
    const html = renderWasteMatter({ related: true, ...input });
    expect(html).not.toContain("Awaiting official minutes");
    expect(html).not.toContain("Council closed the curbside collection procurement");
  }
});
