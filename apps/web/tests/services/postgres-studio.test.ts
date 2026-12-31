import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const container = process.env.LANGFORD_TEST_PG_CONTAINER;

it.skipIf(!container)("keeps staff prompts out of API roles and consumes an answer only once", () => {
  const migration = readFileSync("../../supabase/migrations/20261231212500_private_staff_inference.sql", "utf8");
  const worker = readFileSync("../pipeline/pipeline/ai/staff_worker.py", "utf8");
  const claim = worker.split('CLAIM = """')[1].split('"""')[0].replace("%s", "4");
  const input = `begin;
    create temporary table mock_jobs (args jsonb, job_type text, status text, requested_at timestamptz);
    ${migration.replaceAll("langford_inference", "glimmer_test").replaceAll("public.pipeline_jobs", "mock_jobs")}
    insert into mock_jobs values ('{"path":"/meetings/test"}','check_page','running',now());
    insert into mock_jobs values ('{"path":"/meetings/test"}','check_page','queued',now()) on conflict do nothing;
    select count(*) from mock_jobs;
    update mock_jobs set status='succeeded';
    insert into mock_jobs values ('{"path":"/meetings/test"}','check_page','queued',now()) on conflict do nothing;
    select count(*) from mock_jobs;
    select has_schema_privilege('anon','glimmer_test','USAGE'),
           has_schema_privilege('authenticated','glimmer_test','USAGE'),
           has_schema_privilege('service_role','glimmer_test','USAGE');
    insert into glimmer_test.requests (payload) values ('{"prompt":"test"}');
    insert into glimmer_test.requests (payload, expires_at) values ('{}', now()-interval '1 second');
    with claims as (${claim.replaceAll("langford_inference", "glimmer_test")})
      select count(*) from claims where payload->>'prompt'='test';
    with claims as (${claim.replaceAll("langford_inference", "glimmer_test")})
      select count(*) from claims;
    select count(*) from glimmer_test.requests where claimed_at is not null and payload is null;
    update glimmer_test.requests set answer='{"text":"ok"}' where claimed_at is not null;
    delete from glimmer_test.requests where answer is not null returning answer->>'text';
    select count(*) from glimmer_test.requests where expires_at > now();
    rollback;`;
  const result = execFileSync("docker", ["exec", "-i", container!, "psql", "-U", "postgres", "-Atq", "-v", "ON_ERROR_STOP=1"],
    { input, encoding: "utf8", timeout: 10000 });
  expect(result.trim().split("\n")).toEqual(["1", "2", "f|f|f", "1", "0", "1", "ok", "0"]);
});
