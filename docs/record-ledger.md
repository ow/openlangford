# Record ledger: decisions read by rule, links made by review

A bylaw's adoption can sit in minutes filed under no agenda item, or under another Matter, and the site then says a project is undecided. The ledger reads every decision from the record with rules, no model, and ties it to a bylaw or permit number. A Matter shows a decision only when it names that number. A shared address is a lead for a person, never a transfer.

Nothing here is on by default. The census is read-only. Writes need two switches. No command publishes or edits a page.

## Run the census

From `apps/pipeline` on a machine with `DATABASE_URL` set:

```bash
uv run python -m pipeline.ledger census --output /tmp/record-census.json
```

It opens one `SET TRANSACTION READ ONLY` transaction, runs eight plain `SELECT`s (listed in `pipeline/ledger/corpus.py`), rolls back, makes no model call, and prints a summary table. The JSON file must not exist yet, so an earlier report is never overwritten. `--today YYYY-MM-DD` pins the as-of date and `--seed` pins the hand-check samples, so two runs on the same data give the same file.

The same command reads the fixture or the parser inventory without a database:

```bash
uv run python -m pipeline.ledger census --fixture tests/fixtures/ledger/pre_correction_corpus.json --today 2027-01-01
uv run python -m pipeline.ledger census --inventory ../../research/data-integrity/2026-10-18/canonical-official-motion-inventory-v2.json
```

### What the report separates

| Section | Meaning | What to do with it |
| --- | --- | --- |
| `unlinked_adoptions` | The record holds a carried, unconditional adoption of a bylaw exactly one visible Matter names, and no motion filed under that Matter records it. `where` says whether a motion exists under another item or the decision is in minutes only. | Real gaps. Strandlund 2074 is `minutes_only_no_motion_row`. |
| `ambiguous_owner` | Two or more live Matters name the adopted bylaw. | An editor decides which Matter owns it. |
| `guarded` | Wording a careless reader takes for adoption and the rules did not count: a carried motion to *consider* adopting, a conditional adoption, a defeated one. | Sample it to find false positives in older fixes. |
| `missing_evidence` | The site or a signed bylaw asserts something no decision was found for: status Adopted with no decision, a signed adoption date with no minutes decision, a signed date that differs from the minutes, third reading with nothing after 12 months. | Missing evidence is not proof of the opposite. Find the source. |
| `unattached_minutes` | Minutes sections with no agenda item, how many hold decisions, by year, and outcomes whose motion text the reader could not find. | Measures how widespread the Strandlund pattern is, and the reader's own blind spots. |
| `properties` | Visible numbered properties linking several Matters; address pairs that differ only in street type, checked against the City's street list. Matching coordinates are reported as support, not proof. | Alias candidates. |
| `continuation_candidates` | A Matter with no instrument at a site where exactly one instrument was decided within 24 months and the application kind agrees. Sites with several instruments are held back as ambiguous. | Link candidates for review. Millstream before the correction: Matter 1857 has no number, and Bylaw 1748 is filed under Matter 321 at the other spelling. |
| `review_sample` | Fixed-seed rows from the unlinked and the attached adoptions. | Check by hand: precision from the first, misses from the second. |

## What a rule decides and what it never does

`pipeline/ledger/rules.py` and its TypeScript twin `apps/web/app/services/record-decisions.server.ts` run the same cases from `shared/fixtures/legislative-decisions.json`.

* One motion becomes one claim per clause: proposed, reading, adopted, rescinded, repealed, issued, renewed, or a condition.
* A claim is `decided` only when the motion carried, the clause is not a proposal ("consider adopting", "be brought forward") and no condition is attached. A condition is its own claim and cites its own words.
* Dates keep their kind: `proposed`, `carried`, `defeated`, or `signed` (a date printed on the bylaw copy). `effective` exists in the schema and no rule derives it: the record rarely states it, so it stays empty until a source does.
* City-wide bylaws a motion amends (the Zoning Bylaw, the OCP) are never the instrument.
* Rules never infer an outcome from a later step, never pick between two Matters, and never read an address as identity.

## The stored ledger

Migration `supabase/migrations/20270101020000_record_ledger.sql` adds `record_claims`, `record_claim_instruments`, `matter_instruments`, `record_link_candidates` and two views. All have row level security on and no grants to `anon` or `authenticated`, so nothing is public.

```bash
# Plan only: prints what would change for these meetings.
uv run python -m pipeline.ledger rebuild --meeting 193 248 --bylaws
# Write it.
RECORD_LEDGER_WRITES=1 uv run python -m pipeline.ledger rebuild --meeting 193 248 --bylaws --apply
```

A rebuild must name its meetings. There is no rebuild of everything. It replaces derived rows for that scope and never touches a link an editor accepted.

**Stale claims.** Each claim stores a hash of the text it was read from. `record_claims_current.is_current` is false the moment the motion, minutes section or bylaw text changes, and `matter_record_claims` shows only current claims. A rule change bumps `RULE_VERSION`, which changes every claim key, so a rebuild replaces old rows instead of mixing versions.

**Conflicts.** A signed date that differs from the minutes is kept as two claims with two sources. Nothing picks a winner.

## Aliases and links are proposals

```bash
uv run python -m pipeline.ledger candidates --output /tmp/candidates.json          # plan
RECORD_LEDGER_WRITES=1 uv run python -m pipeline.ledger candidates --apply        # queue them
RECORD_LEDGER_WRITES=1 uv run python -m pipeline.ledger decide --id 12 --accept --by owen --apply
RECORD_LEDGER_WRITES=1 uv run python -m pipeline.ledger revert --id 12 --by owen --apply
```

* Accepting a `matter_instrument` candidate adds one `editor` row to `matter_instruments`. The Matter then shows that instrument's decisions through the view. No motion, item or Matter is moved or merged.
* Accepting a `property_alias` candidate records the judgement only. The merge itself is the existing `merge_address` fix, which an editor approves on the page.
* Every decision and revert is appended to the candidate's `journal`. `revert` removes exactly the row acceptance added.
* `merge_address` now writes what it moved and dropped to `properties.meta.merged.journal`. An editor undoes it by asking in the page note on the kept address; the fix agent's `unmerge_address` replays the journal. A merge made before journals existed is refused, not guessed.

## The investigator

* The verifier no longer asks a model whether a quote proves a legislative step. `legislativeProof` applies the rules to the quote. Minutes that record a carried adoption prove adoption; only a bylaw copy needs a dated adoption line.
* A condition the quote does not prove is stripped from the claim, kept as an open lead, and the run is marked incomplete. The adoption itself stands on its own quote.
* Two tools were added. `decisions(identifier)` returns every rule-read decision on a bylaw or permit across all minutes, including sections filed under no item. `site(topic)` returns other Matters at the same lot or at the same number on a street of another type, labelled as leads. The investigator is still free to search and read anything else.
* Both tools read the source text each time, so they need neither the migration nor a backfill and cannot be stale.

## Rollout order

1. Run the census on production and send back `.summary`, `.unattached_minutes.totals` and `.review_sample`. Hand-check the samples.
2. If the samples hold, merge the migration (it applies on merge to `main`; it adds tables only). `apps/web/app/lib/database.types.ts` needs regenerating after it applies.
3. Rebuild a handful of named meetings with the flag, starting with the two known cases, and compare `matter_record_claims` with the pages.
4. Queue candidates, decide them by hand.
5. Only then consider a reader on the site or in the toolbar. None exists yet.

`MATTER_INVESTIGATOR_SHADOW` stays off. See [matter-investigation.md](matter-investigation.md).

## What still needs production

These are read-only and answer what the fixtures cannot.

```bash
jq '.summary, .unattached_minutes.totals, .properties.suffix_pairs_by_street_list' /tmp/record-census.json
jq '[.unlinked_adoptions[] | select(.instrument == "Bylaw 2074")]' /tmp/record-census.json
jq '.summary.continuation_candidates, [.continuation_candidates.proposed[] | select(.matter_id == 1857)]' /tmp/record-census.json
jq '.unattached_minutes.outcomes_without_operative_text_sample[:10]' /tmp/record-census.json
```

```sql
-- How section text is laid out in the two known cases (the fixture copies are approximations).
SELECT id, agenda_item_id, length(section_text), left(section_text, 500) FROM document_sections WHERE id IN (20857, 11626);
-- Whether bylaw copies carry the dated reading lines the signed-date rule reads.
SELECT count(*) FILTER (WHERE full_text ~* '\madopted\M'), count(*) FILTER (WHERE full_text IS NOT NULL), count(*) FROM bylaws WHERE municipality_id = 1;
```

## Not built

* No page or toolbar reads the stored claims yet. Per-finding context in the toolbar depends on step 1 to 3.
* No web queue for candidates; review is the command line above.
* Permits issued by staff under delegation, and effective dates, have no rule.
* No web news or discovery. `sources` and `source_links` are untouched apart from moving with an address merge, as before.
