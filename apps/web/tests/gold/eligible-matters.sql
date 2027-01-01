-- Run on the isolated evaluation snapshot, psql -XAt -v municipality_id=... -f ...
-- One JSON array. No staff decisions, user data or generated output in the sample frame.
WITH eligible AS (
  SELECT m.id, m.slug, m.first_seen::date AS day,
         CASE
           WHEN concat_ws(' ', m.title, m.identifier) ~* '(temporary use permit|development (variance )?permit|DVP-?[0-9]|TUP-?[0-9])' THEN 'permit'
           WHEN m.title ~* 'correspondence|letter from|^letter ' THEN 'correspondence'
           WHEN concat_ws(' ', m.title, m.identifier) ~* 'bylaw|re-?zon|^Z-?[0-9]' THEN 'bylaw'
           WHEN m.category = 'Finance' OR m.title ~* 'budget|policy|financial' THEN 'budget-policy'
           ELSE 'other'
         END AS kind
  FROM public.matters m
  WHERE m.municipality_id = :municipality_id AND m.merged_into IS NULL AND m.first_seen IS NOT NULL
    AND m.meta->>'hidden' IS NULL AND m.slug ~ '^[a-z0-9-]+$'
    AND NOT EXISTS (SELECT 1 FROM public.page_reviews r WHERE r.path = '/matters/' || m.slug)
    AND NOT EXISTS (SELECT 1 FROM public.pipeline_jobs j WHERE j.job_type IN ('check_page','investigate_matter')
                    AND j.args->>'path' = '/matters/' || m.slug)
), counts AS (
  SELECT e.slug, e.day, e.kind,
         (SELECT count(*) FROM public.agenda_items a WHERE a.matter_id = e.id)
         + (SELECT count(*) FROM public.matter_links l WHERE l.matter_id = e.id AND NOT l.hidden AND l.kind='mention')
         + (SELECT count(*) FROM public.matter_report_mentions p WHERE p.matter_id = e.id AND NOT p.hidden) AS entries
  FROM eligible e
)
SELECT coalesce(json_agg(json_build_object('path','/matters/'||slug,'firstDate',day,'kind',kind,'entries',entries) ORDER BY slug),'[]'::json)
FROM counts;
