# Local Matter review evaluation
Do not treat development replay as hold-out performance. The 50 + 10 December cases helped design these fixes; exclude them and all previously inspected/reviewed cases. Never make human labels from Glimmer output.

From apps/web, compile:
```sh
node_modules/.bin/esbuild scripts/gold-checks.ts --bundle --platform=node --format=esm --packages=external --outfile=node_modules/.gold-checks.mjs '--define:import.meta.env={}'
node_modules/.bin/esbuild scripts/gold-evaluate.ts --bundle --platform=node --format=esm --packages=external --outfile=node_modules/.gold-evaluate.mjs
```
Export the established Studio pipeline Python executable (`PIPELINE_PYTHON`) and `PYTHONPATH` (pipeline package root), and supply Supabase URL and the matching key: SUPABASE_SECRET_KEY for quick checks, VITE_SUPABASE_PUBLISHABLE_DEFAULT_KEY for the investigator. Use explicit --paths on investigator runs. Use the existing local Studio worker environment for Ollama. These scripts never require OpenAI credentials and disable DB usage logging. The transport rejects mutations, unknown relations and foreign hosts.

For live **development only**, use:
```sh
node node_modules/.gold-checks.mjs --paths /matters/slug1,/matters/slug2 --arm quick --runs 2 --output /tmp/dev-quick.json
node node_modules/.gold-checks.mjs --paths /matters/slug1,/matters/slug2 --arm investigator --runs 2 --output /tmp/dev-investigator.json
```
Each output contains the result, stage trace, calls/tokens, elapsed time, and errors. Output file must not exist. The investigator arm does not edit flags, page reviews or matter pages. (The toolbar's Check does: it runs the same investigator after every check of a topic and hands proven findings to the editor as unrated flags, see docs/matter-investigation.md. This harness stays the way to measure it.) The existing live staff rating comparison is only a regression aid: ratings can be inherited into flags and are not independently labelled gold.

## Frozen hold-out
1. Freeze the code revision. Create an isolated read-only snapshot of the **public research corpus** (tables and read-only RPCs used by each arm; see gold-readonly.ts). Use a local PostgREST/Supabase endpoint that implements the real queries. Keep snapshots and credentials out of git. Export selected pages' HTML from the same snapshot into a directory with one `slug.html` file each. The offline CLI reads HTML with `--fixtures PATH` and connects to the provided local snapshot endpoint via `SUPABASE_URL` and its read-only key. Do not point a held-out run at production or make any network fallback. The snapshot needs all reachable history and evidence, not just currently attached records; otherwise new searches are unfairly starved. Snapshot provisioning is an external prerequisite, not automated by this script.
2. Export population from the frozen snapshot (each record `{path, firstDate, kind, entries}`, using canonical non-merged Matter paths, earliest known appearance date, category and number of timeline entries). Exclude previously reviewed and development cases. Save population hash and freeze date. After freeze, sample:
```sh
node node_modules/.gold-evaluate.mjs select population.json RANDOM-SEED 100 $(git rev-parse HEAD) sample.json dev50.json dev10.json other-seen.json
```
The seed should be recorded before seeing model outputs. Sampling balances available era/category/size strata, excludes supplied paths, is reproducible, and picks a fifth for independent second labels.
3. Export sample.primary and sample.secondary to separate label files. A human completes every row before model output is viewed, including real chronology, specific errors with IDs and citations, and decoys whose evidence is outside the filed items. A different human labels the secondary set; reconcile without seeing model results. Never mark incomplete labels complete. Keep empty lists only when a human actually established absence.
4. Run identical HTML and research snapshot against frozen A0/A1/A2/A3 revisions (backport only the harness adapter as needed) and A4 with --arm investigator. Preserve every result including failures. Do not label the current quick branch A3 without checking its actual changes. Repeat twice for stability. A5 second-model comparison and A6 unconstrained investigator require separate local implementation; do not claim those arms were measured.
5. An independent human maps each output to the Assessment type in gold-evaluation.ts (gold IDs, citation entails, wrong-removal decoy, abstention settleability within ten minutes). Include explicit failed rows. Mark verified-clean only with full coverage and zero outstanding issues. Score:
```sh
node node_modules/.gold-evaluate.mjs score labels.json assessments.json
```
This emits denominators and measured counts, not an automatic promotion. Apply Fable's original gates including citation entailment >=95%, zero wrong removals, lower false positives, P95 within nightly budget; no trust in verified-clean until >=100 verified-clean pages and zero material misses. No auto-publication.

## Portable request-level evidence fixture
Capture/replay is also available when a frozen SQL snapshot is inconvenient to keep attached to the evaluation runner. From the **immutable snapshot** with explicit paths, run both arms and collect a single shared cassette. Capture includes anonymous HTML (unless `--fixtures` is supplied), the actual database response bodies, status and relevant headers keyed by full query, RPC arguments and response-affecting request headers. It excludes credentials. Capture reuses existing entries rather than re-reading them.

```sh
node node_modules/.gold-checks.mjs --paths /matters/slug --arm quick --capture-evidence /tmp/quick-capture.json --output /tmp/capture-a3.json
node node_modules/.gold-checks.mjs --paths /matters/slug --arm investigator --extend-evidence /tmp/quick-capture.json --capture-evidence /tmp/shared-evidence.json --output /tmp/capture-a4.json
# Disconnect snapshot network access. If using --fixtures during capture, supply same frozen HTML directory in replay.
node node_modules/.gold-checks.mjs --paths /matters/slug --arm quick --replay-evidence /tmp/shared-evidence.json --output /tmp/replay-a3.json
node node_modules/.gold-checks.mjs --paths /matters/slug --arm investigator --replay-evidence /tmp/shared-evidence.json --output /tmp/replay-a4.json
```

Replay substitutes a dummy DB URL/key, never invokes the original transport, and refuses missing responses; the page-level result fails even if a research helper swallows the error. A new adaptive query can be absent, so a request cassette is **not** itself a complete corpus. Keep the immutable source snapshot available to extend the cassette into a **new** file (never change an existing scored fixture). When any arm discovers a gap, complete the evidence set from that same snapshot and rerun all arms on its final hash. If the original snapshot is unavailable, mark incomplete rather than querying live data; no comparable score. For held-out promotion use frozen labels and the complete corpus, not a live capture. Save fixtures only to a private directory; evidence may include internal review notes.

For a snapshot that retains the review and job **paths** for exclusions, generate the population using
`psql -XAt -v ON_ERROR_STOP=1 -v municipality_id=1 -f tests/gold/eligible-matters.sql > population.json`
with the local snapshot connection selected. Entry count is the number of filed items plus visible mentions and report references before display grouping. Explicitly exclude any other previously examined pages via the selection command. Keep temporary captures and assessments private, outside the repository.
