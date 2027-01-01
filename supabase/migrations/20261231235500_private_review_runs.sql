-- Studio writes audit metadata atomically with a staff check. No grants to web clients,
-- no prompt/response log. Expire old traces opportunistically on subsequent runs.
create table langford_inference.review_runs (
  job_id bigint primary key,
  checked_at timestamptz not null default now(),
  path text not null,
  model text not null,
  digest text not null check (digest ~ '^[a-f0-9]{64}$'),
  trace jsonb not null check (jsonb_typeof(trace) = 'object'),
  -- Text preserves key order so the digest is reproducible. Store only opt-in public page inputs.
  page_snapshot text,
  shadow_of bigint,
  shadow_result jsonb,
  check ((shadow_of is null) = (shadow_result is null)),
  check (shadow_of is null or (shadow_of <> job_id and jsonb_typeof(shadow_result) = 'object'))
);
create index review_runs_retention on langford_inference.review_runs (checked_at);
alter table langford_inference.review_runs enable row level security;
revoke all on langford_inference.review_runs from public, anon, authenticated, service_role;
create unique index pipeline_one_matter_investigation on public.pipeline_jobs ((args->>'quick_job'))
  where job_type = 'investigate_matter';
