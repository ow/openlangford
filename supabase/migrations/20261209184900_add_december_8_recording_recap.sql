-- Editorial recap checked against the City's December 8 recording.
-- Keep agenda items, meeting status, motions and vote evidence intact.
-- The public view stops using this recap when official minutes are ingested.
WITH source AS (
  SELECT $copy$
  {
    "recordingUrl": "https://video.isilive.ca/langford/lite_encoder_CM_2026-12-08-05-31.mp4",
    "entries": [
      {"itemId": 13775, "title": "Council closed the curbside collection procurement", "seconds": 12099, "text": "Council directed staff to close the procurement for curbside garbage and organics collection without awarding a contract or taking further action for now. Staff were also asked to bring forward a separate bylaw to repeal Solid Waste Collection Bylaw 2299. The existing bylaw was not repealed at this meeting."},
      {"itemId": 13772, "title": "2941 Irwin Road: Housing agreement and extra grant", "seconds": 5186, "text": "Council gave Bylaw 2305 its first three readings and directed staff to add $68,320 to Habitat for Humanity Victoria’s existing grant agreement to offset fees. The housing agreement covers 16 affordable ownership homes in the first phase. The bylaw was not adopted."},
      {"itemId": 13773, "title": "768 Meaford Avenue: Four attainable ownership homes", "seconds": 5508, "text": "Council gave Bylaw 2306 its first three readings. The housing agreement would reserve four homes for qualified buyers under Langford’s attainable ownership program. The bylaw was not adopted."},
      {"itemId": 13769, "title": "Regular council meetings will start at 6 p.m. in 2027", "seconds": 3665, "text": "Council approved the proposed 2027 regular meeting schedule as presented, including a 6 p.m. start. Check the City’s published calendar for exact dates and exceptions."},
      {"itemId": 13762, "title": "Council adopted the Dec. 1 special meeting minutes", "seconds": 2516, "text": "Council adopted the consent agenda as presented, which included the Dec. 1 special meeting minutes. Adoption does not establish when the minutes were published online."}
    ]
  }
  $copy$::jsonb AS payload
), target AS (
  SELECT meeting.id, source.payload
  FROM public.meetings AS meeting
  JOIN public.municipalities AS city ON city.id = meeting.municipality_id
  CROSS JOIN source
  WHERE city.slug = 'langford'
    AND meeting.id = 991
    AND meeting.slug = '2026-12-08-regular-council'
    AND meeting.meeting_date = DATE '2026-12-08'
    AND meeting.has_minutes IS NOT TRUE AND meeting.minutes_url IS NULL
    AND lower(meeting.status) <> 'cancelled'
    AND 5 = (SELECT count(*) FROM public.agenda_items AS a
             WHERE a.meeting_id = meeting.id AND a.id IN (13775, 13772, 13773, 13769, 13762))
), updated_meeting AS (
  UPDATE public.meetings AS meeting
  SET meta = jsonb_set(coalesce(meeting.meta, '{}'::jsonb), '{recording_recap}', target.payload)
  FROM target
  WHERE meeting.id = target.id
    AND meeting.has_minutes IS NOT TRUE AND meeting.minutes_url IS NULL
    AND (meeting.meta->'recording_recap' IS NULL OR meeting.meta->'recording_recap' = target.payload)
  RETURNING meeting.id, target.payload
)
UPDATE public.agenda_items AS item
SET meta = jsonb_set(coalesce(item.meta, '{}'::jsonb), '{recording_recap}',
  jsonb_build_object('recordingUrl', updated_meeting.payload->'recordingUrl',
    'entries', jsonb_build_array(updated_meeting.payload->'entries'->0)))
FROM updated_meeting, public.matters AS matter
WHERE item.id = 13775 AND item.meeting_id = updated_meeting.id
  AND item.item_order = '12.1' AND item.title = 'Municipal Waste Management Service'
  AND matter.id = item.matter_id AND matter.slug = 'waste-management-contract-scope'
  AND matter.merged_into IS NULL AND nullif(matter.meta->>'hidden', '') IS NULL
  AND item.meta->'recording_recap' IS NULL;
