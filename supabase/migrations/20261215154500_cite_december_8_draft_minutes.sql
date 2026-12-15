-- Legislative Services supplied the City's draft. Cite it as evidence, not adopted minutes.
-- Keep the recording recap and its anchors, and do not change canonical minutes or votes.
WITH target AS (
  SELECT m.id, m.meta->'recording_recap' AS recap
  FROM public.meetings AS m
  JOIN public.municipalities AS city ON city.id = m.municipality_id
  WHERE city.slug = 'langford' AND m.id = 991
    AND m.slug = '2026-12-08-regular-council' AND m.meeting_date = DATE '2026-12-08'
    AND m.has_minutes IS NOT TRUE AND m.minutes_url IS NULL AND lower(m.status) <> 'cancelled'
    AND m.meta->'recording_recap'->>'recordingUrl' = 'https://video.isilive.ca/langford/lite_encoder_CM_2026-12-08-05-31.mp4'
    AND jsonb_typeof(m.meta->'recording_recap'->'entries') = 'array'
), revised AS (
  SELECT id, recap, (recap || jsonb_build_object(
    'draftMinutesUrl', 'https://pub-langford.escribemeetings.com/FileStream.ashx?DocumentId=19651',
    'entries', (SELECT jsonb_agg(
      CASE
        WHEN entry->>'itemId' = '13775' AND entry->>'seconds' = '12099'
          AND entry->>'text' = 'Council directed staff to close the procurement for curbside garbage and organics collection without awarding a contract or taking further action for now. Staff were also asked to bring forward a separate bylaw to repeal Solid Waste Collection Bylaw 2299. The existing bylaw was not repealed at this meeting.'
        THEN jsonb_set(entry, '{text}', to_jsonb((entry->>'text') || ' The draft minutes record Councillor Colby Harder as opposed.'))
        WHEN entry->>'itemId' = '13771' AND entry->>'seconds' = '4696'
          AND entry->>'text' = 'Council backed Mayor Stew Young and Councillor Wendy Hobbs for the Foundry West Shore & Sooke Leadership Advisory Circle through December 2030. An earlier motion to name Young and Councillor Colby Harder was defeated.'
        THEN jsonb_set(entry, '{text}', to_jsonb((entry->>'text') || ' The draft minutes record that Harder withdrew an initial Young–Hobbs motion and opposed the final appointment.'))
        ELSE entry
      END ORDER BY position)
      FROM jsonb_array_elements(recap->'entries') WITH ORDINALITY AS ordered(entry, position))
  )) AS new_recap
  FROM target
)
UPDATE public.meetings AS m
SET meta = jsonb_set(m.meta, '{recording_recap}', revised.new_recap)
FROM revised WHERE m.id = revised.id AND m.meta->'recording_recap' = revised.recap
  AND m.has_minutes IS NOT TRUE AND m.minutes_url IS NULL
  AND lower(m.status) <> 'cancelled'
  AND m.meta->'recording_recap' IS DISTINCT FROM revised.new_recap;
