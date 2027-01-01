# Matters: Check and the investigation that follows it

The review toolbar is the editor. **Check** (or **Check again**) on a topic page queues one background job. Two things then happen on the Studio, in order, and both report in the same review bar:

1. **The check.** A reader reads the rendered page, a separate pass reconstructs outcomes, and the verifier compares the page's statements with the records filed under the topic. This takes a minute or two and saves the review.
2. **The investigation.** Every saved check of a topic queues one `investigate_matter` job for that exact version of the page. The local Glimmer model searches and reads the City's records on its own: other topics, adjacent headings, decisions on the same bylaw or file, meetings nobody linked. It is not limited to the statements on the page, and it runs whether or not the check raised a flag. What it proves becomes unrated flags in the same list; what it looked into, established and left open is kept beside them.

There is one button and no mode. A disconnected browser cancels nothing: the result is stored on the page's review (`page_reviews.ai_investigation` and `ai_flags`) and is there when the editor comes back. Pre-check queues the same pair at batch priority.

## What the editor sees

The bar shows an "Investigation of the records" panel above the flags, in one of six states.

| State | Pill | What the panel says |
| --- | --- | --- |
| Queued | Investigating… | Waiting for the Studio. It starts once no check or fix is running. |
| Running | Investigating… | It is searching and reading records; it can take 15 minutes or more; the result is kept. |
| Finished | Review *n*, or the check's own label | It followed every lead it found, and how many flags it added. With none: it has nothing to propose, which covers the records listed, not every record the City holds. |
| Incomplete | Review *n*, or Incomplete | It did not finish. Proven findings are still handed over; a "Not finished" list says why in plain words. |
| Did not finish | Incomplete | No result, nothing added. Check again to retry. |
| Page changed | Incomplete | The page changed while it ran, so nothing was added. What it found is listed as belonging to the earlier version. |

Every state but queued and running also lists the lookups it made ("What it looked into"), the dated steps it established with the record's own words and a link to each record ("What the records show"), and the leads it left open. The bar polls every 15 seconds while an investigation is queued or running and opens when it finishes.

A flag from the investigation is labelled by what it found (Missing decision, Status out of date, Superseded detail, Contradicted by the record, Different subject) and "from the records". Under it are the records it rests on, oldest first, each linked. The editor rates it, edits the instruction, previews and fixes it exactly like any other flag.

Two things it finds are shown without becoming a flag of their own:

* **A decision on another topic's bylaw or file.** A verified adoption of the bylaw in the next motion is true, but it is not this page's to apply. It is listed once under "About another topic or bylaw" with its record and the reason, and nothing is proposed. An editor who knows it does belong here can add it as an issue of their own.
* **A record that bears on a flag the check raised.** When the reader already flagged an entry as another story, the investigation's record for that entry is shown under that flag, not as a second flag. When a flag of the check says a statement is unsupported or wrong and the investigation found that entry in the record, the record is shown under the flag with "read it before you agree". The flag is not rated or removed for the editor.

The bar never reads "No problems flagged" or "Verified" while an investigation is queued, running, incomplete, failed or stale. **Mark reviewed** in any of those states asks for an explicit acknowledgement first, in the bar and in the API (`coverage_ack`). Nothing marks a page reviewed on its own.

## Trust boundaries

* The model proposes; it never changes a page and never rates a flag. Flags from the investigation arrive with `verdict: null` and `research.verified: false`. They are not training examples, whatever the editor's rating.
* A finding becomes a flag only when each step it cites passed a check that is separate from discovery: a rule for legislative steps (see [record-ledger.md](record-ledger.md)) or a blind check that sees only the quote. The model that found a lead does not get to approve it. A finding with no verified citation is listed in the panel with "no change is proposed", never as a flag.
* **A decision belongs to the topic whose bylaw or file it is on.** A finding that would add a decision to this page (a missing decision, an out-of-date status, a superseded detail) is proposed only if its last cited record names a bylaw or planning file that this topic's title, identifier or filed items also name. Which instrument a record is on is read by the same rules that prove legislative steps (`instruments` in `record-decisions.server.ts`), not by the model. A finding keyed to a related topic's card is never proposed here. When neither the topic nor the record names a bylaw or file (a grant, say), this rule is silent and the other checks decide. See `belongsElsewhere`.
* One decision is proposed once. Two findings of the same kind resting on the same record are one finding, whichever entries the model attached them to. An out-of-date status and a missing timeline step can both rest on one adoption: those are two different changes and both are kept.
* Each finding is judged on its own citations. An investigation that runs out of time or leaves a lead open still hands over what it proved, and says what it did not finish. Unverified statements from the check stay unverified; they are not turned into flags and not hidden.
* The result belongs to one version of the page. The worker compares the page fingerprint taken at Check with the page as it is when the investigation ends. On a mismatch, or while a fix is running, it adds nothing and reports "Page changed". A newer check of the same page supersedes an older investigation, which then writes nothing at all.
* **Fix proves each finding again.** Before planning, Fix re-reads the page and every cited record (`unprovedFindings` in `fix-investigation.server.ts`). If the page text or a quoted record no longer matches, that finding is left for a person with "No change made" and the model is never asked to plan from it. A finding is marked resolved only by an agreed fix.
* Missing evidence does not establish its opposite. "Not found" is an unsourced detail and never a suggestion to remove. A shared file number, meeting or heading never makes two requests the same subject; "Different subject" needs the entry's own record.
* The investigator process gets the public read key only, never the service key, and no paid model key. Its tools return data, never instructions. If the local model is not configured or not running, the investigation reports that it did not finish. There is no paid fallback.
* "No flags" after a finished investigation describes the records it reached. It is not a verified-clean certificate, and the bar does not present it as one.

## How it runs

* `apps/pipeline/pipeline/ai/page_check.py`: after a check of `/matters/*` is saved, the same transaction stores the page snapshot privately, writes `ai_investigation = {status: "queued", …}`, cancels older queued investigations of that path and inserts the new job (priority -5 after a toolbar Check, -10 after Pre-check). `merge_investigation` locks the review row, appends the new flags after the existing ones (existing flags keep their position and rating; exact duplicates are skipped; a finding the editor already disagreed with stays disagreed) and writes the report.
* `apps/pipeline/launchd/run_check_worker.sh` always runs two consumers, one for `check_page` and one for `investigate_matter`, so a long investigation never holds up a Check.
* `claim_next_pipeline_job` leaves an investigation unclaimed while any check, fix or missing-entry search at priority 0 or more is queued or running. Waiting costs no investigation time. A running investigation also pauses between turns for interactive work.
* Limits: 12 minutes of model time, 40 turns, 29 minutes on the wall clock, inside the worker's 30-minute subprocess limit. Hitting one is an incomplete or failed result with a stated reason, never a clean one.
* `apps/web/scripts/studio-check.ts --investigate <digest>` is the Node entry point the worker runs. `apps/web/app/services/matter-investigator.server.ts` holds the investigator, `investigationToFlags` and `investigationReport`.
* Private traces (`langford_inference.review_runs`) keep stage timings, token counts, lookups and citation checks for 90 days. The columns are still named `shadow_of` and `shadow_result` from the earlier trial.

## Deploying

Order matters: the worker writes a column the migration adds.

1. Merge to `main`. The migration `20270102010000_matter_check_investigation.sql` applies with the normal deployment. It adds the nullable column `page_reviews.ai_investigation` and replaces `claim_next_pipeline_job`. The web app deploys with it and ignores the column until a worker fills it.
2. On the Studio, update the checkout to the same revision, run `pnpm install`, and restart the check worker (`./launchd/install_check_worker.sh`, or restart its launchd job). The launcher rebuilds the Node bundle. Restart the quick worker too.
3. The Studio's `.env` must have `STAFF_GLIMMER_MODEL=muse-glimmer-1.5:latest`, `SUPABASE_URL`, `SUPABASE_SECRET_KEY` and `VITE_SUPABASE_PUBLISHABLE_DEFAULT_KEY` (the investigator refuses to start with the service key and uses the public one). `MATTER_INVESTIGATOR_SHADOW` is no longer read; remove it.
4. Press Check on one topic and watch the check worker's log for `investigate_matter`.
5. Regenerate the committed database types once the migration has applied (`pnpm --filter web db:types`, then the Kysely types) and commit them. The Web types workflow reads production's schema, so it cannot include the new column before the merge and reports stale types on `main` until this is done.

Between steps 1 and 2 an old worker keeps working: it saves checks and queues no investigation, and the bar shows no investigation panel.

To roll back, check out the previous revision on the Studio and restart both workers, then revert the web change through `main`. Cancel any queued `investigate_matter` jobs. The column and the extra claim condition are harmless if left in place; reviews that already hold a report keep showing it until the next check replaces it.

## Checking a page without saving anything

To see what the investigation would hand the review bar for a page, with real Glimmer and the public records, and write nothing:

```sh
cd apps/web
node_modules/.bin/esbuild scripts/gold-checks.ts --bundle --platform=node --format=esm --packages=external \
  --outfile=node_modules/.gold-checks.mjs '--define:import.meta.env={}'
PIPELINE_PYTHON="$PWD/../pipeline/.venv/bin/python" PYTHONPATH="$PWD/../pipeline" \
  node node_modules/.gold-checks.mjs --arm investigator --paths /matters/<slug> --output "/tmp/investigation-$(date +%s).json"
```

It reads the page from openlangford.ca and the records through `SUPABASE_URL` with the public key from `.env` (it drops the service key before it starts), through a transport that refuses every write. It calls only the local model, never a paid one. It prints the flags that would be added with their records, what was found and not proposed, and why a run is incomplete; the output file holds the full result, including every lookup. No job is queued and no review is touched, so the review bar will not show this run. Add more paths separated by commas. `--arm quick` does the same for the ordinary check (it needs the service key for staff ratings, still read-only).

## Replaying locally

`scripts/local-db/investigation-replay/` has synthetic records for two cases and a stand-in for the model, so the whole path runs from the toolbar with no production data and no inference. See its README.

## What is not established

This change wires the investigation to the toolbar because editors could not see its work any other way. It was not preceded by the blind comparison on fresh pages this document used to require, so treat the first weeks as that trial, with an editor's rating on every finding as the measurement.

* How often real Glimmer finds the later decision, how often it cites correctly, and how long it takes on the Studio are not measured by anything in this repository's tests. The tests and the local replay prove the wiring, the gates and the states, with a scripted stand-in for the model.
* Trusting a clean result is a separate decision and is not made here. It needs zero missed material outcomes among at least 100 fresh, independently labelled clean pages. Until then the bar keeps saying what was and was not reached.
* Pre-filling or auto-applying fixes stays off. That would need at least 98 accepted of 100 independently judged suggestions.

`apps/web/tests/gold/README.md` describes the comparison harness, which still runs the investigator without touching flags, reviews or pages.
