-- One queued successor can survive a running check of older content.
-- Already queued requests coalesce. Running jobs retain their own unique
-- constraint/lease; the claim gate below cannot start a successor early.
drop index public.pipeline_one_live_page_check;
create unique index pipeline_one_live_non_property_check on public.pipeline_jobs ((args->>'path'))
  where job_type = 'check_page' and status in ('queued','running') and (args->>'path') not like '/properties/%';
create unique index pipeline_one_queued_page_check on public.pipeline_jobs ((args->>'path'))
  where job_type = 'check_page' and status = 'queued';
create unique index pipeline_one_running_page_check on public.pipeline_jobs ((args->>'path'))
  where job_type = 'check_page' and status = 'running';

CREATE OR REPLACE FUNCTION public.claim_next_pipeline_job(worker_id text, job_types text[] DEFAULT NULL::text[]) RETURNS SETOF public.pipeline_jobs
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
BEGIN
    RETURN QUERY
    WITH next_job AS (
        SELECT pj.id
        FROM pipeline_jobs pj
        WHERE pj.status = 'queued'
          AND pj.attempt_count < pj.max_attempts
          AND (job_types IS NULL OR pj.job_type = ANY(job_types))
          -- Only checks of this exact page are serialized. A pending lead or
          -- a property Fix is a dependency, not time spent holding a worker.
          AND (pj.job_type <> 'check_page' OR (
              NOT EXISTS (
                  SELECT 1 FROM pipeline_jobs active
                  WHERE active.job_type = 'check_page' AND active.status = 'running'
                    AND active.args->>'path' = pj.args->>'path'
              )
              AND NOT EXISTS (
                  SELECT 1 FROM properties p JOIN pipeline_jobs lead
                    ON lead.args->>'property_id' = p.id::text
                  WHERE pj.args->>'path' = '/properties/' || p.slug
                    AND lead.job_type = 'property_lead' AND lead.status IN ('queued', 'running')
              )
              AND NOT EXISTS (
                  SELECT 1 FROM page_reviews r
                  WHERE r.path = pj.args->>'path' AND r.path LIKE '/properties/%' AND r.status = 'fixing'
              )
              AND pg_try_advisory_xact_lock(hashtextextended('check_page:' || (pj.args->>'path'), 0))
          ))
          AND (
              NOT (pj.args ? 'source_meeting_id')
              OR pg_try_advisory_xact_lock(
                  pj.municipality_id::integer,
                  hashtext(pj.args->>'source_meeting_id')
              )
          )
          AND NOT EXISTS (
              SELECT 1
              FROM pipeline_jobs running
              WHERE running.status = 'running'
                AND running.id <> pj.id
                AND running.municipality_id = pj.municipality_id
                AND running.args ? 'source_meeting_id'
                AND pj.args ? 'source_meeting_id'
                AND running.args->>'source_meeting_id' = pj.args->>'source_meeting_id'
          )
        ORDER BY pj.priority DESC, pj.requested_at ASC
        FOR UPDATE SKIP LOCKED
        LIMIT 1
    )
    UPDATE pipeline_jobs
    SET status = 'running',
        locked_by = worker_id,
        locked_at = timezone('utc'::text, now()),
        started_at = COALESCE(started_at, timezone('utc'::text, now())),
        attempt_count = attempt_count + 1,
        last_error = NULL
    WHERE id IN (SELECT id FROM next_job)
    RETURNING pipeline_jobs.*;
END;
$$;
