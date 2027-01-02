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

A flag from the investigation is labelled by what it found (Missing decision, Status out of date, Superseded detail, Contradicted by the record, Different subject) and "from the records". Under it are the records it rests on, oldest first, each linked. A "Missing decision" also shows the entry Fix adds to the timeline if the editor agrees: its date, label, title and quoted passage. The editor rates it, edits the instruction, previews and fixes it exactly like any other flag.

Two things it finds are shown without becoming a flag of their own:

* **A decision on another topic's bylaw or file.** A verified adoption of the bylaw in the next motion is true, but it is not this page's to apply. It is listed once under "About another topic or bylaw" with its record and the reason, and nothing is proposed. An editor who knows it does belong here can add it as an issue of their own.
* **A record that bears on a flag the check raised.** When the reader already flagged an entry as another story, the investigation's record for that entry is shown under that flag, not as a second flag. When a flag of the check says a statement is unsupported or wrong and the investigation found that entry in the record, the record is shown under the flag with "read it before you agree". The flag is not rated or removed for the editor.

The bar never reads "No problems flagged" or "Verified" while an investigation is queued, running, incomplete, failed or stale. **Mark reviewed** in any of those states asks for an explicit acknowledgement first, in the bar and in the API (`coverage_ack`). Nothing marks a page reviewed on its own.

## Trust boundaries

* The model proposes; it never changes a page and never rates a flag. Flags from the investigation arrive with `verdict: null` and `research.verified: false`. They are not training examples, whatever the editor's rating.
* A finding becomes a flag only when each step it cites passed a check that is separate from discovery: a rule for legislative steps (see [record-ledger.md](record-ledger.md)) or a blind check that sees only the quote. The model that found a lead does not get to approve it. A finding with no verified citation is listed in the panel with "no change is proposed", never as a flag.
* **A decision belongs to the topic whose bylaw or file it is on.** A finding that would add a decision to this page (a missing decision, an out-of-date status, a superseded detail) is proposed only if its last cited record names a bylaw or planning file that this topic's title, identifier or filed items also name. Which instrument a record is on is read by the same rules that prove legislative steps (`instruments` in `record-decisions.server.ts`), not by the model. A finding keyed to a related topic's card is never proposed here. When neither the topic nor the record names a bylaw or file (a grant, say), this rule is silent and the other checks decide. See `belongsElsewhere`.
* One decision is proposed once. Two findings of the same kind resting on the same record are one finding, whichever entries the model attached them to. An out-of-date status and a missing timeline step can both rest on one adoption: those are two different changes and both are kept.
* **A dated entry is history.** A later decision does not make an earlier entry wrong, so a finding that a later record adds to the story (a missing decision, an out-of-date status, a superseded detail) is never proposed as an edit to the entry the model hung it on. It is the page's: "Status out of date" asks for the status to be updated, and when the record of that decision is not on the timeline a "Missing decision" asks for that step to be added. Whether it is on the timeline is read from the page's entries, not from the model's label, so a "superseded detail" hung on a correct earlier reading becomes the missing step. See `pageProposals`.
* **"Different subject" needs three things, and the model's say-so is none of them.** Every cited passage is from the record of the entry it would remove (a hearing held under another item at the same meeting says nothing about this entry; which item a quoted passage belongs to is proved as described under "which agenda item" below, not taken from where the minutes are filed). Those words do not name this topic's own bylaw or file, read by the record rules. And a blind check, shown only the subject and the quoted words, finds the record unrelated; "related context" or "unclear" keeps the entry. The answer is stored with the run, and a finding without it never becomes a flag. See `anotherSubject`.
* **Related context is not proposed for removal.** An entry the page shows as "Discussed in another item", or as a related topic's step, is expected to be mainly about something else. The investigation reports what that entry's own record says, in the panel, and proposes nothing. Whether it still helps the reader is an editor's call; the page reader and Fix's own two-record proof still cover an entry that does not concern the topic at all.
* Each finding is judged on its own citations. An investigation that runs out of time or leaves a lead open still hands over what it proved, and says what it did not finish. Unverified statements from the check stay unverified; they are not turned into flags and not hidden.
* The result belongs to one version of the page. The worker compares the page fingerprint taken at Check with the page as it is when the investigation ends. On a mismatch, or while a fix is running, it adds nothing and reports "Page changed". A newer check of the same page supersedes an older investigation, which then writes nothing at all.
* **A "Missing decision" is shown with the exact entry it adds, and Fix writes that entry and no other.** When the finding is made, the entry is read from the cited record (`citedStep` in `page-links.server.ts`): the agenda item the quoted decision is proved to be under (next point), its meeting date, its label, its title and the passage shown under it, which is the proving motion's own words. The bar shows it under the flag, with a line saying why it is that item. At Fix, after the finding's records are proved again, the entry is read again; if the item, date, label, title or passage differs from what was shown, nothing is added. Otherwise the item is linked to the topic as an entry an editor approved, the way an accepted suggestion is (`linkCitedStep`, logged as `agent:link_step`). It does not depend on the missing-entry search having offered that item. Nothing is searched or guessed: when the records do not single out one item, the flag says why and the step is left for a person. The item stays on whatever topic holds it, and an item already on the page is never added twice.
* **Which agenda item a quoted decision is under is proved from the quoted words, never taken from the filing.** Minutes are often one section for a whole heading ("10. BYLAWS"), filed under no agenda item or under one of several, holding the adjacent votes of each. So the item is the one whose motion, as the meeting's motion rows record it, stands in the cited record where the quote is: the quote holds that motion through to its end, or lies inside it (`citedItem` in `page-links.server.ts`; whole-word matching, so "Bylaw No. 201" is not found in "Bylaw No. 2011"). A quote that covers the motions of several items is this topic's only when exactly one of them names a bylaw or file of this topic's own, read by the record rules. A quote that touches no motion leaves only the filing, which stands when nothing speaks against it: no other item's motion is in that record, and the quote names no bylaw or file the item's own title and motions lack. Otherwise no item is offered. The investigator asks this of the words it verified (the internal `cited_item` lookup, which the model cannot call) to decide whether a decision is off the timeline, so an out-of-date status adds a "Missing decision" only when the item is proved and not among the page's entries. When a meeting's record of that decision cannot be placed under one item, the run is left incomplete and says so ("It could not tell which agenda item records the decision of …"), since it could not check whether the timeline shows the step; a "Missing decision" the model itself reported is still shown, with the reason no entry is offered. At Fix the same proof is run again; a motion that has moved to another item, or no longer stands in the quoted passage, means nothing is added.
* **Each finding approves one kind of change.** Agreeing that the status is out of date approves a new summary and status line, and nothing on the timeline: whatever the planner proposes beyond `rewrite_summary` is reported and not done, and the rewrite keeps every entry's stored headline. Agreeing that a decision is missing approves that one entry and nothing else: the program adds it, no model is asked, and the summary and status are not rewritten. Agreeing with both does both. This holds when only findings of the investigation are agreed; an editor's note or a flag of the ordinary check in the same run brings the ordinary fix with it.
* **Fix proves each finding again.** Before planning, Fix re-reads the page and every cited record (`unprovedFindings` in `fix-investigation.server.ts`). If the page text or a quoted record no longer matches, that finding is left for a person with "No change made" and the model is never asked to plan from it. A finding is marked resolved only by an agreed fix.
* Missing evidence does not establish its opposite. "Not found" is an unsourced detail and never a suggestion to remove. A shared file number, meeting or heading never makes two requests the same subject.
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

To see what a check's investigation would hand the review bar for a topic, with real Glimmer and the public records, and write nothing:

```sh
cd apps/pipeline
.venv/bin/python -m pipeline.ai.page_check /matters/<slug> --output "/tmp/investigation-$(date +%s).json"
```

This is the worker's own path, not a separate harness. It builds the worker's Node runner from the checkout (as a second file, so a running consumer's runner is not replaced), takes the snapshot a check keeps for its investigation (the page as it reads now, fetched past the cache, and its topic), and hands that snapshot to the same `--investigate` run the `investigate_matter` job makes. The result passes the worker's own checks: the fingerprint must match, and every flag must be an unrated, unverified, sourced proposal. It prints the flags the worker would add with their records, what was found and not proposed, why a run is incomplete, and whether the page changed while it ran (the worker then adds nothing). `--output` keeps the whole result: the snapshot, every lookup, the flags and the report.

What it can reach:

* The only key is the site's publishable one, read from `apps/web/wrangler.toml` together with the public database address. No `.env` value is used, and the runner starts with nothing else in its environment: no service key, no database password, no paid-model key. It refuses to start if a service key is present.
* Every database request goes through `readOnlyFetch`, which allows reads of the public tables and three search functions and refuses everything else.
* It opens no database connection of its own, queues no job and saves no run, so the review bar will not show this run.
* It asks only the local model on the loopback port. If that is not running, it says the investigation did not finish.

What it cannot show: the flags already on the page's review are staff-only, so it does not drop a finding that repeats one (the worker does), and it does not run the ordinary check that comes first.

To investigate a page as an earlier check read it, add `--snapshot FILE`. The file holds that check's page snapshot, `{"page": …, "matter": …}`: the text of `langford_inference.review_runs.page_snapshot`, or an earlier `--output` of this command (which carries it). The snapshot must be of the same topic. The run says whether the public page still reads the same; if it does not, the findings are for the snapshot's page and the worker would add none of them. Without `--snapshot` the command takes the snapshot itself, so a topic with no earlier one needs nothing more.

For a local stack instead of the public site, add `--origin http://127.0.0.1:5183` (the dev server) with `SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_DEFAULT_KEY` set to that stack's values; both addresses must be loopback.

`apps/web/tests/gold/README.md` has the comparison harness (`gold-checks.ts --arm investigator`), which prints the same flags for several pages and can record and replay the records it read. It reads `.env` and does not go through the worker.

## Replaying locally

`scripts/local-db/investigation-replay/` has synthetic records for two cases and a stand-in for the model, so the whole path runs from the toolbar with no production data and, where the model is not installed, no inference. It runs in a local stack of its own (`langford-replay`), never in the development database, and its scripts run on macOS's bash 3.2. See its README.

## What is not established

This change wires the investigation to the toolbar because editors could not see its work any other way. It was not preceded by the blind comparison on fresh pages this document used to require, so treat the first weeks as that trial, with an editor's rating on every finding as the measurement.

* How often real Glimmer finds the later decision, how often it cites correctly, and how long it takes on the Studio are not measured by anything in this repository's tests. The tests and the local replay prove the wiring, the gates and the states, with a scripted stand-in for the model.
* What real Glimmer plans at Fix for an investigation's finding is not measured either. The replay carries an approved "status out of date" finding through Fix to the edit with scripted answers for the planner, the citation judge and the summary writer: that proves the hand-off, the re-proof, the gates and the writes, and nothing about the model's plan.
* Whether real Glimmer's blind check separates an unrelated request from related context as an editor would is not measured. The structure around it is tested: it is asked only when the passage is the entry's own record and does not name the topic's own bylaw or file, and only "unrelated" lets the finding through.
* An entry added for a missing decision is a linked entry ("Discussed in another item"), not one of the topic's own steps, and the summary writer works from the topic's own steps. The status changes only through the agreed "Status out of date" finding. Filing the linked item as the topic's own step is left to an editor.
* Trusting a clean result is a separate decision and is not made here. It needs zero missed material outcomes among at least 100 fresh, independently labelled clean pages. Until then the bar keeps saying what was and was not reached.
* Pre-filling or auto-applying fixes stays off. That would need at least 98 accepted of 100 independently judged suggestions.

`apps/web/tests/gold/README.md` describes the comparison harness, which still runs the investigator without touching flags, reviews or pages.
