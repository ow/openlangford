# Replaying Check and its investigation locally

Synthetic records and a scripted stand-in for the model, so the path from the toolbar's **Check** to the
investigation's findings in the review bar runs on one machine with no production data and no inference.

| File | What it is |
| --- | --- |
| `seed.sql` | Two invented topics. Every name, number and date is made up. It needs an **empty** database with the migrations applied. |
| `glimmer_stand_in.py` | Answers on Ollama's loopback port (11434) in Ollama's wire format. A fixed program, not a model: it only understands `seed.sql`. It proves the wiring, never Glimmer's judgment. Do not run it on the Studio. |
| `workers.sh` | The check, investigation and quick consumers against a local stack. It never reads the checkout's `.env`. |

The two topics mirror real cases without copying them:

* `/matters/rockland-road-rezoning-bylaw-3011`: the page says the bylaw is one step from final approval. The adoption
  is filed under another topic, in an item that also adopts Bylaw 3027. Expect one "Status out of date" finding that
  rests on the third reading and the adoption.
* `/matters/harvest-fair-funding-2010`: the second entry shares file 1770-01 but its own record is another society's
  request. Expect one "Different subject" finding on that entry.

In both, the ordinary check raises no flag, so the finding can only come from the investigation.

## Steps

With the repository's Docker stack (`scripts/local-db/README.md`). **This empties the local database**, including
any copy of the public data you loaded.

```bash
source scripts/local-db/lib.sh
supa start && supa db reset --no-seed --yes
scripts/local-db/apply-migrations.sh
lpsql < scripts/local-db/investigation-replay/seed.sql
scripts/local-db/create-admin.sh

python3 scripts/local-db/investigation-replay/glimmer_stand_in.py --log /tmp/model-calls.jsonl &   # or real Ollama
STAFF_GLIMMER_MODEL=muse-glimmer-1.5:latest LOCAL_CRON=false scripts/local-db/dev.sh &             # web on :5173
scripts/local-db/investigation-replay/workers.sh                                                    # the three consumers
```

Then, in a browser:

1. Log in at `http://localhost:5173/login` as `admin@langford.local` / `local-admin-password`.
2. Open one of the two topics and press **Check** in the review toolbar.
3. The pill reads "Investigating…" once the check is saved. Leave the page.
4. Come back after the worker log shows `investigate_matter` finished. The bar shows the investigation's report and
   its finding, with the records it rests on.

To see the other states:

* **Page changed:** press Check again and, while the investigation is queued, change the page:
  `update matters set meta = jsonb_set(meta, '{status_line}', '"Edited."') where id = 201;`
* **Incomplete:** stop the stand-in after the check is saved and before the investigation starts.
* **Did not finish:** rename `apps/web/node_modules/.studio-check.mjs` in the same window, then put it back.
* **Fix refuses a finding that no longer holds:** agree with the Rockland finding, then
  `update motions set text_content = 'That Council defer consideration of Bylaw No. 3011.' where id = 3802;` and
  press Fix. The bar reports "Changed nothing… Needs a person" and the log shows no model call.

The stand-in proposes no fix plan, so an agreed finding that still holds ends at "the agent didn't say what to do".
Fix with a real plan needs the real model.

## What was and was not run

The steps above from `glimmer_stand_in.py` onward were run in an Amp orb against Postgres 17, PostgREST and GoTrue
started by hand, because Docker does not run there. The `supa` and `lpsql` lines are the repository's usual way to
get the same empty local database and were not executed in the orb.

With real Glimmer, skip the stand-in and have Ollama serve `muse-glimmer-1.5:latest` on its usual port. The seed's
two findings then depend on the model, which is the point of that run.
