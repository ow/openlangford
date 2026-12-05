-- The City recording contains 35.35 seconds before the imported transcript.
-- Keep existing transcript/agenda times and citations in their original clock.
UPDATE public.meetings
SET video_url = 'https://pub-langford.escribemeetings.com/Players/ISIStandAlonePlayer.aspx?Id=b3e00e65-8200-4120-b0bd-ebbdbe192c08',
    meta = jsonb_set(COALESCE(meta, '{}'::jsonb), '{recording_alignment}',
      jsonb_build_object(
        'video_url', 'https://pub-langford.escribemeetings.com/Players/ISIStandAlonePlayer.aspx?Id=b3e00e65-8200-4120-b0bd-ebbdbe192c08',
        'offset_seconds', 35.35
      )),
    updated_at = now()
WHERE slug = '2026-11-23-regular-council'
  AND meeting_date = DATE '2026-11-24'
  AND minutes_url LIKE '%b3e00e65-8200-4120-b0bd-ebbdbe192c08%'
  AND meta->'external_transcript'->>'sha256' = 'f73a030148b3dc12f6510af6485de484a6c3e9571a07f8ec9b4d4906b2b5c51e'
  AND video_url IS NULL;
