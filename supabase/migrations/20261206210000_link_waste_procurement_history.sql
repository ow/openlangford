-- The December 8 staff report (eSCRIBE document 19622) continues the same
-- procurement whose scope came to Council on June 15. The 2025 direction
-- and Bylaw 2299 are its background, not the same proceeding or a contract award.
-- These statements also run on an empty database and leave other links alone.

UPDATE public.matters AS m
SET meta = jsonb_set(coalesce(m.meta, '{}'::jsonb), '{reviewed_continuations}',
    coalesce(m.meta->'reviewed_continuations', '[]'::jsonb) ||
    '[{"title":"Municipal Waste Management Service","from":"2026-12-08","through":"2027-03-31"}]'::jsonb)
FROM public.municipalities AS city
WHERE m.municipality_id = city.id AND city.slug = 'langford'
  AND m.slug = 'waste-management-contract-scope' AND m.merged_into IS NULL
  AND nullif(m.meta->>'hidden', '') IS NULL
  AND NOT (coalesce(m.meta->'reviewed_continuations', '[]'::jsonb) @>
    '[{"title":"Municipal Waste Management Service","from":"2026-12-08","through":"2027-03-31"}]'::jsonb);

UPDATE public.agenda_items AS a
SET matter_id = scope.id,
    meta = coalesce(a.meta, '{}'::jsonb) || jsonb_build_object(
      'matter_match', jsonb_build_object('reason', 'reviewed_continuation', 'score', 1, 'at', now()))
FROM public.meetings AS meeting
JOIN public.municipalities AS city ON city.id = meeting.municipality_id
JOIN public.matters AS scope ON scope.municipality_id = city.id
WHERE a.meeting_id = meeting.id AND city.slug = 'langford'
  AND meeting.slug = '2026-12-08-regular-council'
  AND meeting.meeting_date = DATE '2026-12-08'
  AND a.item_order = '12.1' AND a.title = 'Municipal Waste Management Service'
  AND a.matter_id IS NULL AND NOT coalesce(a.meta->'staff_matter' ? 'matter_id', false)
  AND scope.slug = 'waste-management-contract-scope' AND scope.merged_into IS NULL
  AND nullif(scope.meta->>'hidden', '') IS NULL;

-- Preserve prior moderation. Elevate only existing unreviewed, visible links
-- so the scope timeline can show the older evidence as related background.
UPDATE public.matter_links AS links
SET source = 'reviewed_official_history'
FROM public.matters AS scope
JOIN public.municipalities AS city ON city.id = scope.municipality_id
JOIN public.matters AS prior ON prior.municipality_id = city.id
WHERE city.slug = 'langford' AND scope.slug = 'waste-management-contract-scope'
  AND prior.slug IN ('residential-and-public-waste-collection', 'residential-garbage-and-organics-collection')
  AND scope.merged_into IS NULL AND prior.merged_into IS NULL
  AND links.kind = 'related_matter' AND links.review IS NULL AND NOT links.hidden
  AND links.source = 'resolver'
  AND ((links.matter_id = scope.id AND links.related_matter_id = prior.id)
    OR (links.related_matter_id = scope.id AND links.matter_id = prior.id));

UPDATE public.matters AS scope
SET last_seen = greatest(scope.last_seen, meeting.meeting_date)
FROM public.agenda_items AS a
JOIN public.meetings AS meeting ON meeting.id = a.meeting_id
JOIN public.municipalities AS city ON city.id = meeting.municipality_id
WHERE scope.id = a.matter_id AND city.slug = 'langford'
  AND scope.municipality_id = city.id AND scope.slug = 'waste-management-contract-scope'
  AND meeting.slug = '2026-12-08-regular-council' AND meeting.meeting_date = DATE '2026-12-08'
  AND a.item_order = '12.1' AND a.title = 'Municipal Waste Management Service'
  AND scope.last_seen IS DISTINCT FROM greatest(scope.last_seen, meeting.meeting_date);
