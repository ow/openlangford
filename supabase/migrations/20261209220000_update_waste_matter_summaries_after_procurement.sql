-- Bring two stale matter overviews up to date from the December 8 recording.
-- Item 13775 remains the only December 8 timeline item. Do not change lifecycle
-- status, the agenda preview, October's adoption, or any formal vote record.
WITH reviewed_recording AS (
  SELECT city.id AS municipality_id
  FROM public.meetings AS meeting
  JOIN public.municipalities AS city ON city.id = meeting.municipality_id
  JOIN public.agenda_items AS item ON item.meeting_id = meeting.id
  WHERE city.slug = 'langford' AND meeting.id = 991
    AND meeting.slug = '2026-12-08-regular-council' AND meeting.meeting_date = DATE '2026-12-08'
    AND lower(meeting.status) <> 'cancelled'
    AND item.id = 13775 AND item.item_order = '12.1' AND item.matter_id = 195
    AND item.meta->'recording_recap'->'entries' @> '[{"itemId":13775,"seconds":12099}]'::jsonb
), copy AS (
  SELECT * FROM (VALUES
    (195, 'waste-management-contract-scope', 'Active',
      $old$Langford is exploring a contracted curbside garbage and organics service for residences with six units or less, replacing the current system of separate private subscriptions. Three preliminary service models estimated annual costs per serviced dwelling of $239.87, $283.91 and $254.86; actual costs will depend on contractor proposals.$old$,
      'Report received Jun 15, 2026; staff plan to seek proposals with Colwood.',
      'Council closed the procurement for curbside garbage and organics collection on December 8 without awarding a contract. The proposal would have served residential properties with up to six units.',
      'Procurement closed December 8, 2026; no contract awarded.'),
    (1665, 'residential-garbage-and-organics-collection', 'Adopted',
      $old$A municipally contracted curbside garbage and organics service will be required for residential properties with up to six units, with some exemptions possible. Staff expect the fee to be under $300.00 per year and say coordinated collection could reduce average costs, truck traffic and illegal dumping.$old$,
      'Bylaw adopted October 5, 2026; a collection contract had not yet been awarded.',
      'Council adopted Solid Waste Collection Bylaw 2299 on October 5. On December 8, Council closed the procurement without awarding a contract and asked staff to bring back a separate repeal bylaw.',
      'Adopted October 5, 2026. Council asked for a repeal bylaw on December 8, but did not repeal Bylaw 2299 at that meeting.')
  ) AS values_for_matter(id, slug, status, old_summary, old_status_line, summary, status_line)
)
UPDATE public.matters AS matter
SET plain_english_summary = copy.summary,
    meta = jsonb_set(matter.meta, '{status_line}', to_jsonb(copy.status_line))
FROM reviewed_recording CROSS JOIN copy
WHERE matter.municipality_id = reviewed_recording.municipality_id
  AND matter.id = copy.id AND matter.slug = copy.slug AND matter.status::text = copy.status
  AND matter.merged_into IS NULL AND nullif(matter.meta->>'hidden', '') IS NULL
  AND matter.plain_english_summary = copy.old_summary AND matter.meta->>'status_line' = copy.old_status_line;
