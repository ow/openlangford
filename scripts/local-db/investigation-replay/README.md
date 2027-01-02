# Replaying Check and its investigation locally

Synthetic records and a scripted stand-in for the model, so the path from the toolbar's **Check** to the
investigation's findings in the review bar runs on one machine with no production data and no inference.

| File | What it is |
| --- | --- |
| `stack.sh up\|web\|down` | The replay's own local stack and the web app against it. |
| `seed.sql` | Two invented topics. Every name, number and date is made up. It refuses to load into a database that already holds records. |
| `glimmer_stand_in.py` | Answers on Ollama's loopback port (11434) in Ollama's wire format. A fixed program, not a model: it only understands `seed.sql`. It proves the wiring, never Glimmer's judgment. Do not run it on the Studio. It is careless on purpose in one way a real run was: it proposes the bylaw adopted in the next motion as a missing step of this page. With `--reader-flags` its page reader also flags an entry that shares no word with the heading. At Fix it also plays the planner, the citation judge, the summary writer and the checks after it, for the Rockland findings only. |
| `workers.sh` | The check, investigation and quick consumers against the replay's stack. It never reads the checkout's `.env`. |
| `supabase/config.toml` | The Supabase CLI project for the replay's stack (`langford-replay`). |

## It has its own database

The replay never uses the development database (`langford-local`, API on 54321, database on 54322). It runs in a
second stack, `langford-replay`, with its own containers and data volume, API on 55321, database on 55322, Studio on
55323 and the web app on 5183. Every script in this directory selects that stack itself (`LOCAL_DB_STACK=replay`), so
there is no step here that starts, empties, migrates or writes to `langford-local`, and the two can run side by side.
With Docker it needs room for a second set of Supabase containers.

The scripts run on the bash 3.2 that macOS ships.

The five topics mirror real cases without copying them:

* `/matters/rockland-road-rezoning-bylaw-3011`: the page says the bylaw is one step from final approval. The adoption
  is filed under another topic, in an item that also adopts Bylaw 3027. Expect one "Status out of date" finding that
  rests on the third reading and the adoption, and the adoption of Bylaw 3027 listed under "About another topic or
  bylaw" with nothing proposed.
* `/matters/harvest-fair-funding-2010`: the second entry shares file 1770-01 but its own record is another society's
  request. Expect one "Different subject" finding on that entry. With `--reader-flags` the reader flags that entry
  first; the investigation then adds no second flag and its record appears under the reader's.
* `/matters/cedar-lane-townhouses-bylaw-4027`: the page stops at third reading. The adoption is in the minutes as the
  City prints them: one "10. BYLAWS" section, filed under no agenda item, that holds the adoption of Bylaw 4011 and
  then of Bylaw 4027. Each vote is its own agenda item (4101 and 4102) in the motions. The stand-in quotes the
  minutes, as a real run did. Expect "Status out of date" and "Missing decision", the second showing the entry for
  item 4102 ("Bylaw No. 4027: 30 Cedar Lane (ADOPTION)") with "Why this item: The quoted minutes hold the motion
  recorded under this item (motion:4102)", and the adoption of Bylaw 4011 under "About another topic or bylaw".
  Agreeing with the missing decision alone and pressing Fix links item 4102 and nothing else. To see the refusals,
  change the records in the replay database first: file the section under the neighbour
  (`update document_sections set agenda_item_id = 4101 where id = 18499`) and the entry is still item 4102; move the
  motion after approving (`update motions set agenda_item_id = 4101 where id = 4102`) and Fix adds nothing; reword
  the motion row before Check so the minutes no longer hold it
  (`update motions set text_content = 'Adoption of Bylaw No. 4027 was moved and carried.' where id = 4102`) and the
  entry is still item 4102, now with "Why this item: The quoted minutes name Bylaw 4027, which only this item at the
  meeting is about. None of the meeting's motion rows holds these words." Give the neighbouring item that number as
  well (`update agenda_items set title = 'Bylaw No. 4011 and Bylaw No. 4027: Cedar Lane (ADOPTION)' where id = 4101`)
  and the run comes back incomplete: "It could not tell which agenda item records the decision of 2022-05-17
  (section:18499), so it did not check whether the timeline shows it." No entry is offered.
* `/matters/temporary-use-permit-for-a-climbing-school`: Council carried a motion to issue one permit at two
  meetings, and both items are on the timeline. The second has no motion row: its vote is only in the minutes, in a
  "8. PERMITS" section filed under no agenda item, under the item's printed heading and beside the next item's vote.
  The summary gives no date. The stand-in's judge says, as a real run did, that the page presents the permit as issued
  on the first date. Expect a finished run with no flag and nothing for Fix, and the January vote under "Already on
  this page". Give the summary the first date
  (`update matters set plain_english_summary = 'Council issued a temporary use permit on December 20, 2021 that lets a climbing school operate at 40-120 Quarry Road for 12 months.' where id = 401`)
  and Check again: the finding now stands as one "Superseded detail" flag to rate.
* `/matters/harbour-lane-road-closure-bylaw-4916`: the page says the road closure bylaw is one step from final
  approval. Council adopted it four weeks later at a meeting whose agenda items stop before the bylaws: no agenda
  item and no motion row holds the adoption, only the minutes ("9. BYLAWS", filed under no item), beside the adoption
  of Bylaw 4883, which does have an item. Two years on Council adopted Bylaw 5095, which a staff report says will
  amend Bylaw 4916; nothing of it is filed under this topic. The stand-in's judge follows the story to its end, as a
  real run did, and reports one finding whose chain finishes on the adoption of Bylaw 5095. Expect:
  * one "Status out of date" finding to rate, resting on the third reading and the minutes' own words for Bylaw
    4916. Agree and Fix rewrites the status and nothing else;
  * no "Missing decision" and no entry offered: there is no agenda item to link, and item 6001 (Bylaw 4883) is not
    borrowed. The adoption is listed under "In the records, not proposed as an edit" with its passage and the reason;
  * the adoptions of Bylaw 5095 and Bylaw 4883 under "About another topic or bylaw", with nothing proposed;
  * an unfinished run, which says it could not tell which agenda item records the decision of June 29, 2020.

Without `--reader-flags` the ordinary check raises no flag on these pages, so a finding can only come from the
investigation.

To see approvals kept apart when an editor's own issue is in the same run, start the stand-in with
`--careless-planner`, add an issue of your own on the Rockland page ("Add an issue of your own for the agent to fix"),
agree with one finding and press Fix. With "Status out of date" agreed the summary and status change and no entry is
added; with "Missing decision" agreed the entry is added and the status stays. The model log names what each plan
was asked about: the editor's issue and the status finding are never in the same plan.

## Steps

```bash
scripts/local-db/investigation-replay/stack.sh up        # the replay's stack: schema, synthetic records, local admin
scripts/local-db/investigation-replay/stack.sh web &     # web app on http://127.0.0.1:5183
scripts/local-db/investigation-replay/workers.sh         # the three consumers, reading pages from :5183
```

The model is whatever answers on 127.0.0.1:11434. On the Studio that is Ollama serving `muse-glimmer-1.5:latest`;
the two findings then depend on the model, which is the point of that run. Anywhere without the model, start the
stand-in first: `python3 scripts/local-db/investigation-replay/glimmer_stand_in.py --log /tmp/model-calls.jsonl &`.

On the Studio, run this from a checkout of its own (a `git worktree` is enough), not the one the launchd check worker
runs from: `workers.sh` rebuilds `apps/web/node_modules/.studio-check.mjs`, the runner that worker uses.

`stack.sh up` empties the replay's database each time. `stack.sh down` stops the stack and deletes its data.

In an Amp orb, run the long-lived commands as supervised services instead of background jobs:

```bash
amp orb service start glimmer-stand-in --port 11434 --command 'exec python3 scripts/local-db/investigation-replay/glimmer_stand_in.py --log /tmp/model-calls.jsonl'
amp orb service start langford-replay-web --port 5183 --command 'exec scripts/local-db/investigation-replay/stack.sh web'
amp orb service start langford-replay-workers --command 'exec scripts/local-db/investigation-replay/workers.sh'
```

Then, in a browser:

1. Log in at `http://127.0.0.1:5183/login` as `admin@langford.local` / `local-admin-password`.
2. Open one of the two topics and press **Check** in the review toolbar.
3. The pill reads "Investigating…" once the check is saved. Leave the page.
4. Come back after the worker log shows `investigate_matter` finished. The bar shows the investigation's report and
   its finding, with the records it rests on.

To see the other states:

The states below need SQL on the replay's database. Open it with
`LOCAL_DB_STACK=replay bash -c 'source scripts/local-db/lib.sh && lpsql'`.

* **Page changed:** press Check again and, while the investigation is queued, change the page:
  `update matters set meta = jsonb_set(meta, '{status_line}', '"Edited."') where id = 201;`
* **Incomplete:** stop the stand-in after the check is saved and before the investigation starts.
* **Did not finish:** rename `apps/web/node_modules/.studio-check.mjs` in the same window, then put it back.
* **Fix refuses a finding that no longer holds:** agree with the Rockland finding, then
  `update motions set text_content = 'That Council defer consideration of Bylaw No. 3011.' where id = 3802;` and
  press Fix. The bar reports "Changed nothing… Needs a person" and the log shows no model call.

## From the finding to the edit

On the Rockland topic, after Check has returned its finding:

1. Two unrated flags are waiting, both for the whole page and both resting on the same two records: "Status out of
   date" and "Missing decision". Under the second is the entry Fix would add: April 19, 2022, "Discussed in another
   item", "Bylaws for adoption", quoting the adopting motion. Nothing targets the March 1 entry. There is no Fix
   button yet.
2. Press the thumbs-up ("Yes, fix it") on one or both. That is the approval: the wrench reads "Fix 1" or "Fix 2".
3. Press it.
   * Only "Missing decision": the April 19 entry is added. No model is asked, and the summary, status and badge stay
     as they were.
   * Only "Status out of date": the summary, status line and badge change (Third Reading to Adopted). The timeline
     is the same, entry for entry.
   * Both: both.
   In every case the March 1 entry is unchanged, item 3802 stays on its own topic, and no other topic is touched.
4. The review is left at "fixed" with "Looks good" and "Still needs work". The agent never marks it reviewed.

Start the stand-in with `--careless-planner` to see the boundary held against a plan that oversteps: with only the
status agreed, its plan also rewords the March 1 entry, and Fix reports that as not done.

With the stand-in, the planner, the citation judge, the summary writer and the checks are fixed rules over this seed
(see the top of `glimmer_stand_in.py`). They prove that an approved finding travels through the real Fix, its gates
and its writes, and that a changed record stops it. They say nothing about what the real model would plan. The
stand-in plans only the status finding (the program settles a missing decision itself); for the Harvest finding it answers that it cannot fix it, and Fix changes
nothing. On the Harvest page the stand-in also plays the blind subject check that a "Different subject" finding
needs: unrelated when the entry's quoted words share no distinctive word with the page's heading.

## What was and was not run

Every step above was run in an Amp orb on the Docker-free stack (`scripts/local-db/native.sh`), with bash 3.2.57
first on the `PATH` for every script, from `stack.sh up` to the findings in the review bar, the approved Fix and its
edit, and the refusal after a cited record changed. A full dump of the
development database, which held records at the time, was identical before and after.

The Docker path (`supabase start` for a second project beside `langford-local`) was not executed: an orb cannot run
containers. Neither was anything on macOS itself.
