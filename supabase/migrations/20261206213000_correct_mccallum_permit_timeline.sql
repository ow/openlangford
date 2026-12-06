-- The archived July staff reports (18629, 18727) say TUP26-0005 inside
-- the report despite 0007 in the filenames. The August notice also says
-- 0005. December item 8.4 and its staff report concern 988 McCallum Road.
DO $$
DECLARE
    rv_id bigint;
    parking_id bigint;
    agenda_id bigint;
BEGIN
    SELECT rv.id, parking.id, a.id INTO rv_id, parking_id, agenda_id
    FROM public.agenda_items a
    JOIN public.meetings mt ON mt.id = a.meeting_id
    JOIN public.municipalities city ON city.id = mt.municipality_id
    JOIN public.matters rv ON rv.id = a.matter_id AND rv.municipality_id = city.id
    JOIN public.matters parking ON parking.municipality_id = city.id
    WHERE city.slug = 'langford'
      AND mt.slug = '2026-12-08-regular-council' AND mt.meeting_date = DATE '2026-12-08'
      AND a.item_order = '8.4' AND a.title = 'TUP26-0007 - 988 McCallum Road'
      AND a.meta->'matter_match'->>'reason' = 'identifier_exact:TUP 26-0007'
      AND NOT coalesce(a.meta->'staff_matter' ? 'matter_id', false)
      AND rv.slug = 'temporary-use-permit-for-outdoor-recreational-vehicle'
      AND rv.identifier = 'TUP 26-0007' AND rv.merged_into IS NULL
      AND parking.slug = 'additional-parking-988-mccallum-rd'
      AND parking.identifier IS NULL AND parking.merged_into IS NULL
      AND NOT EXISTS (SELECT 1 FROM public.matters m WHERE m.identifier = 'TUP 26-0005')
      AND NOT EXISTS (SELECT 1 FROM public.matters m WHERE m.id <> rv.id
          AND m.municipality_id = city.id AND m.merged_into IS NULL
          AND regexp_replace(m.identifier, '\s+', '', 'g') IN ('TUP26-0005', 'TUP26-0007'))
    FOR UPDATE OF a, rv, parking;

    IF agenda_id IS NULL THEN
        RETURN;
    END IF;

    UPDATE public.matters SET identifier = 'TUP 26-0005' WHERE id = rv_id;
    UPDATE public.matters SET identifier = 'TUP 26-0007',
        last_seen = greatest(last_seen, DATE '2026-12-08')
    WHERE id = parking_id;

    UPDATE public.agenda_items SET matter_id = parking_id,
        meta = jsonb_set(meta, '{matter_match}',
            jsonb_build_object('reason', 'reviewed_official_permit', 'score', 1, 'at', now()))
    WHERE id = agenda_id;

    -- Only rewind a last-seen date introduced by the false match.
    UPDATE public.matters SET last_seen = coalesce((
        SELECT max(mt.meeting_date) FROM public.agenda_items a
        JOIN public.meetings mt ON mt.id = a.meeting_id WHERE a.matter_id = rv_id
    ), first_seen)
    WHERE id = rv_id AND last_seen = DATE '2026-12-08';
END $$;
