-- Provisional outcomes from the City's Dec 8 recording. Preserve the reviewed
-- recap, as well as canonical minutes, votes, motions and meeting status.
WITH source AS (
  SELECT $recap$
  [
    {"itemId":13761,"order":"6.1","seconds":2516,"title":"Council adopted the Nov. 24 regular meeting minutes","text":"The consent agenda passed as presented and included adoption of the Nov. 24 regular council meeting minutes."},
    {"itemId":13764,"order":"8.1","seconds":2788,"title":"Council received its first annual housing-target report","text":"Council received the report for Sept. 1, 2025 through Aug. 31, 2026 and directed staff to post it and send it to the provincial Minister of Housing with the resolution."},
    {"itemId":13765,"order":"8.2","seconds":2903,"title":"Notice ordered for the catering parking variance at 832 McCallum Road","text":"Council directed staff to notify nearby owners and occupiers that it would consider reducing the off-street parking requirement for the catering business in Unit 223. Council did not issue the variance at this meeting."},
    {"itemId":13766,"order":"8.3","seconds":3136,"title":"Notice ordered for the parking variance at 830 McCallum Road","text":"Council directed staff to give notice that it would consider reducing required parking for contractor-service use in Units 124 and 126. Council did not issue the variance at this meeting."},
    {"itemId":13767,"order":"8.4","seconds":3544,"title":"Notice ordered for 988 McCallum Road employee parking","text":"Council directed staff to give notice that it would consider a three-year temporary use permit for employee parking on part of the property. The proposed conditions limit parking to staff personal vehicles and require compliance with the environmental recommendations. Council did not issue the permit at this meeting."},
    {"itemId":13768,"order":"8.5","seconds":175,"title":"RCMP expansion crane-swing item removed from the agenda","text":"Council approved the agenda as amended, removing the request for crane-swing authorization at 693 Hoffman Avenue and renumbering the meeting schedule item. No crane-swing authorization was decided at this meeting."},
    {"itemId":13771,"order":"9.1","seconds":4696,"title":"Council chose Young and Hobbs for the Foundry advisory circle","text":"Council backed Mayor Stew Young and Councillor Wendy Hobbs for the Foundry West Shore & Sooke Leadership Advisory Circle through December 2030. An earlier motion to name Young and Councillor Colby Harder was defeated."}
  ]
  $recap$::jsonb AS entries,
  'https://video.isilive.ca/langford/lite_encoder_CM_2026-12-08-05-31.mp4'::text AS recording_url
), target AS (
  SELECT m.id, s.entries, s.recording_url
  FROM public.meetings m
  JOIN public.municipalities city ON city.id = m.municipality_id
  CROSS JOIN source s
  WHERE city.slug = 'langford' AND m.id = 991
    AND m.slug = '2026-12-08-regular-council' AND m.meeting_date = DATE '2026-12-08'
    AND m.has_minutes IS NOT TRUE AND m.minutes_url IS NULL
    AND lower(m.status) <> 'cancelled'
    AND m.meta->'recording_recap'->>'recordingUrl' = s.recording_url
    AND jsonb_typeof(m.meta->'recording_recap'->'entries') = 'array'
    AND jsonb_array_length(m.meta->'recording_recap'->'entries') <= 12
    AND (SELECT count(*) FROM jsonb_array_elements(s.entries) AS e
         JOIN public.agenda_items a ON a.id = (e->>'itemId')::integer
          AND a.item_order = e->>'order' AND a.meeting_id = m.id) = jsonb_array_length(s.entries)
), combined AS (
  SELECT m.id, target.recording_url, existing.value || coalesce((
    SELECT jsonb_agg(e - 'order' ORDER BY n)
    FROM jsonb_array_elements(target.entries) WITH ORDINALITY AS fresh(e, n)
    WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(existing.value) old
                      WHERE old->>'itemId' = e->>'itemId')
  ), '[]'::jsonb) AS entries
  FROM target
  JOIN public.meetings m ON m.id = target.id
  CROSS JOIN LATERAL (SELECT m.meta->'recording_recap'->'entries' AS value) existing
), updated AS (
  UPDATE public.meetings m
  SET meta = jsonb_set(m.meta, '{recording_recap,entries}', c.entries)
  FROM combined c
  WHERE m.id = c.id AND m.has_minutes IS NOT TRUE AND m.minutes_url IS NULL
    AND jsonb_array_length(c.entries) <= 12
  RETURNING m.id, c.recording_url, c.entries
)
UPDATE public.agenda_items a
SET meta = jsonb_set(coalesce(a.meta, '{}'::jsonb), '{recording_recap}',
  jsonb_build_object('recordingUrl', u.recording_url, 'entries', jsonb_build_array(e)))
FROM updated u CROSS JOIN LATERAL jsonb_array_elements(u.entries) AS e
WHERE a.meeting_id = u.id AND a.id = (e->>'itemId')::integer
  AND a.matter_id IS NOT NULL AND a.meta->'recording_recap' IS NULL;
