# Replaying Check and its investigation locally

Synthetic records and a scripted stand-in for the model, so the path from the toolbar's **Check** to the
investigation's findings in the review bar runs on one machine with no production data and no inference.

| File | What it is |
| --- | --- |
| `seed.sql` | Two invented topics. Every name, number and date is made up. It needs an **empty** database with the migrations applied. |
| `glimmer_stand_in.py` | Answers on Ollama's loopback port (11434) in Ollama's wire format. A fixed program, not a model: it only understands `seed.sql`. It proves the wiring, never Glimmer's judgment. Do not run it on the Studio. It is careless on purpose in one way a real run was: it proposes the bylaw adopted in the next motion as a missing step of this page. With `--reader-flags` its page reader also flags an entry that shares no word with the heading. |
| `workers.sh` | The check, investigation and quick consumers against a local stack. It never reads the checkout's `.env`. |

The two topics mirror real cases without copying them:

* `/matters/rockland-road-rezoning-bylaw-3011`: the page says the bylaw is one step from final approval. The adoption
  is filed under another topic, in an item that also adopts Bylaw 3027. Expect one "Status out of date" finding that
  rests on the third reading and the adoption, and the adoption of Bylaw 3027 listed under "About another topic or
  bylaw" with nothing proposed.
* `/matters/harvest-fair-funding-2010`: the second entry shares file 1770-01 but its own record is another society's
  request. Expect one "Different subject" finding on that entry. With `--reader-flags` the reader flags that entry
  first; the investigation then adds no second flag and its record appears under the reader's.

Without `--reader-flags` the ordinary check raises no flag on either page, so a finding can only come from the
investigation.

## Steps

**This empties the local database**, including any copy of the public data you loaded. `data/` must hold no export,
or `reset.sh` loads it and the seed's ids collide (in an orb there is none).

```bash
scripts/local-db/reset.sh                                                                 # empty schema and the local admin
source scripts/local-db/lib.sh && lpsql -q < scripts/local-db/investigation-replay/seed.sql

python3 scripts/local-db/investigation-replay/glimmer_stand_in.py --log /tmp/model-calls.jsonl &   # or real Ollama
STAFF_GLIMMER_MODEL=muse-glimmer-1.5:latest LOCAL_CRON=false scripts/local-db/dev.sh &             # web on :5173
scripts/local-db/investigation-replay/workers.sh                                                    # the three consumers
```

In an Amp orb, run the three long-lived commands as supervised services instead of background jobs:

```bash
amp orb service start glimmer-stand-in --port 11434 --command 'exec python3 scripts/local-db/investigation-replay/glimmer_stand_in.py --log /tmp/model-calls.jsonl'
amp orb service start langford-web --port 5173 --command 'STAFF_GLIMMER_MODEL=muse-glimmer-1.5:latest LOCAL_CRON=false exec scripts/local-db/dev.sh --port 5173 --host 127.0.0.1'
amp orb service start langford-review-workers --command 'exec scripts/local-db/investigation-replay/workers.sh'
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

Every step above was run in an Amp orb on the Docker-free stack (`scripts/local-db/native.sh`), from `reset.sh` to
the findings in the review bar. On a machine with Docker the same commands use the Supabase CLI stack; that path
was not executed here.

With real Glimmer, skip the stand-in and have Ollama serve `muse-glimmer-1.5:latest` on its usual port. The seed's
two findings then depend on the model, which is the point of that run.
