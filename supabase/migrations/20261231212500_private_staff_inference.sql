-- Transient exchange between the authenticated staff route and the Studio.
-- Never exposed through PostgREST. No persistent history of prompts or answers.
create schema langford_inference;
revoke all on schema langford_inference from public, anon, authenticated, service_role;
create unlogged table langford_inference.requests (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '10 minutes'),
  payload jsonb,
  claimed_at timestamptz,
  answer jsonb,
  check (payload is null or jsonb_typeof(payload) = 'object'),
  check (pg_column_size(payload) <= 2000000),
  check (pg_column_size(answer) <= 500000)
);
alter table langford_inference.requests enable row level security;
revoke all on langford_inference.requests from public, anon, authenticated, service_role;

-- The page itself is durable work. No duplicate checks for a given page.
create unique index pipeline_one_live_page_check on public.pipeline_jobs ((args->>'path'))
  where job_type = 'check_page' and status in ('queued','running');
create index pipeline_page_check_history on public.pipeline_jobs ((args->>'path'), requested_at desc)
  where job_type = 'check_page';
