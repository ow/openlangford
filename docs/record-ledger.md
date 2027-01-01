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
| `guarded` | Wording a careless reader takes for adoption and the rules did not count: a carried motion to *consider* adopting, a conditional adoption, a defeated one, and Council's consent to another body's bylaw. | Sample it to find false positives in older fixes. |
| `record_conflicts` | The record disagrees with itself: a heading that prints one stage over a carried motion for another (`heading_disagrees_with_motion`), or one bylaw adopted at two meetings (`adopted_at_more_than_one_meeting`). A conflicted step is never counted as a decision. | An editor settles each one from the signed bylaw. |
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
* An amending bylaw's title names its parent first ("Elections Bylaw No. 1819, Amendment No. 2, Bylaw No. 2267"). Only the amending bylaw is the instrument. A bylaw number under three digits is a series or amendment number and is never one.
* Consent to another body's bylaw ("consent to the CRD Board adopting Bylaw No. 4719") is kind `consent`. It is never an adoption by Council.
* Adoption named as a point in time ("after adoption of", "within one year of adoption of") and an agenda amended to add an adoption are not adoptions.
* Minutes print a stage over each bylaw motion. When the heading and the motion disagree (FIRST READING over "That Council adopt"), the claim carries `conflict`, is not `decided`, and proves neither step.
* A motion row holds only the motion's words, so it is read under its agenda item's title, which prints the same stage ("… (FIRST READING)").
* One step recorded twice at a meeting, as a motion row and in the minutes, is one decision. When a heading contradicts either record, the other carries the conflict too. A clean decision at another meeting is never touched: Bylaws 1596 and 1597 keep their 2016 adoptions and lose the October 19, 2015 ones.
* A bylaw with clean adoptions at two meetings and no heading to contradict either keeps both, and every row says so (`adopted_at_other_meetings` in the census, `other_adoption_dates` in the `decisions` tool). No rule picks the date.
* An outcome is recognised by how it is printed: upper case (`CARRIED.`), mixed case after "Motion", mixed case in bold (`**Carried.**`, the Markdown minutes of 2013 to 2016), or mixed case alone on its line. The same word inside a sentence is never an outcome.
* Rules never infer an outcome from a later step, never pick between two Matters, and never read an address as identity.

## The stored ledger

Migration `supabase/migrations/20270101020000_record_ledger.sql` adds `record_claims`, `record_claim_instruments`, `matter_instruments`, `record_link_candidates` and three views. All have row level security on and no grants to `anon` or `authenticated`, so nothing is public.

```bash
# Plan only: prints what would change for these meetings.
uv run python -m pipeline.ledger rebuild --meeting 193 248 --bylaws
# Write it.
RECORD_LEDGER_WRITES=1 uv run python -m pipeline.ledger rebuild --meeting 193 248 --bylaws --apply
```

A rebuild must name its meetings. There is no rebuild of everything. It replaces derived rows for that scope and never touches a link an editor accepted.

**Stale claims.** A claim is a copy, so the views check the copy against its source on every read. `record_claims_current.is_current` is false the moment any of these changes: the motion, minutes section or bylaw text; the agenda item title a motion was read under; the meeting a record belongs to or that meeting's date; a bylaw copy's number. `matter_record_claims` shows only current claims, and uses a derived Matter link only while the Matter's identifier and title are what they were, so a corrected bylaw number stops showing the old bylaw's decisions before any rebuild. A merged or hidden Matter shows nothing.

A rebuild then replaces the claim. The claim key covers the source hash and the date, so an edit that keeps the same bylaw and step is replaced too. A rule change bumps `RULE_VERSION`, which changes every claim key, so a rebuild replaces old rows instead of mixing versions.

**One step recorded twice.** When a heading contradicts one record of a step, the other record of it at the same meeting is contested as well. The store keeps `conflict` only on the claim whose own heading or item title caused it. `record_claims_read` works out the contest on read, so it ends when the record that caused it changes. `matter_record_claims.other_adoption_dates` lists any other date a clean adoption of the same bylaw is recorded on; while it is not empty, no row settles the date.

**Conflicts.** A signed date that differs from the minutes is kept as two claims with two sources. Nothing picks a winner. A step whose heading in the minutes contradicts its motion is stored with `conflict` set and `decided` false, and the table refuses a conflicted claim marked decided. Consent to another body's bylaw is stored as kind `consent`.

**Held.** This migration is not to be merged yet. The v1 rules failed the hand check on production (see Rollout order), and nothing should be stored until the v2 census passes one.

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
* `candidates --apply` brings the undecided queue in line with the census. A pending lead the census no longer proposes is marked `withdrawn` and cannot be accepted; it returns to pending if it is proposed again. A pending lead's evidence is refreshed. An accepted or rejected candidate is never changed. It writes only from the database, never from a fixture.
* `merge_address` is unchanged from `main`. An earlier revision of this work journalled the merge and gave the fix agent an `unmerge_address` action. Both were removed: the undo matched a note such as "do not unmerge", did not tie the request to one alias, and replayed its journal in separate writes that could fail half way and still report success. An undo needs one database transaction for the merge and one for the undo, and an editor's authorization that names the alias. Until that exists a wrong merge is corrected by hand.

## The investigator

* The verifier no longer asks a model whether a quote proves a legislative step. `legislativeProof` applies the rules to the quote. Minutes that record a carried adoption prove adoption; only a bylaw copy needs a dated adoption line.
* The rule's "no" is final for an adoption, a reading or a defeat when the motion's own words name the bylaw: a consent, a deadline counted from adoption, a parent bylaw, a condition, a defeat, or a heading that contradicts the motion is rejected without asking a model. The rule reads the whole record, so a quote that leaves the contradicting heading out is still caught.
* Each bylaw a statement names is checked on its own. The step that goes forward is rewritten to what the quote proves ("Council adopted Bylaw 2074."). Another bylaw, or anything else the statement says happened (registered, sold, in force), becomes an open lead and the run is incomplete.
* A finding keeps the citations that were verified. One failed citation leaves the run incomplete; it no longer discards an adoption proved on its own (2148/2150 Millstream, Bylaw 1719).
* A condition the quote does not prove is stripped from the claim, kept as an open lead, and the run is marked incomplete. The adoption itself stands on its own quote.
* Two tools were added. `decisions(identifier)` returns every rule-read decision on a bylaw or permit across all minutes, including sections filed under no item. `site(topic)` returns other Matters at the same lot or at the same number on a street of another type, labelled as leads. The investigator is still free to search and read anything else.
* Both tools read the source text each time, so they need neither the migration nor a backfill and cannot be stale.

## Address pages in the quick check

Check on an address page used to read the page and stop: the record check only knew topics and meetings, and reported the gap as "no supporting records were found". It now compares the page's statements with the records, proposal by proposal.

* Each topic linked to the address is its own context, and so is each meeting item linked to it directly. A statement on the page (a card's badge, summary and "where it stands" line, each timeline row) names its context and can be proved only from that context's records. The lead may draw on any of them.
* A context holds the topic's own items with their motions, reports and minutes, its signed bylaw, and every step on its own bylaw or file read by rule from all motions and minutes. That is how an adoption with no motion row reaches the topic (Bylaw 1891 at 2895 West Shore Parkway, minutes section 11654).
* Nothing is gathered by location. Other lots on the street, another proposal at the same lot and a closed meeting held the same night are never evidence. A search may roam, but a record it cites is dropped unless it is one of the statement's own.
* An adopted bylaw is only that. The verifier is told adoption does not show land was sold or transferred.
* One topic can hold several permits (988 McCallum Road: TUP20-0006 issued in 2023, TUP26-0007 noticed in 2026). A statement about one is never proved or contradicted by a passage about another of the same kind, in the first quote or after a search. The statement's own words say which permit it means; a timeline row that names none takes its meeting item's title and motions. On the record's side the quoted words decide first, then the motion or text around them, and the record's title last, so a mislabelled report moves nothing. This is decided by rule before the blind check (`differentFile` in `citation-gate.server.ts`) and applies to address pages only.
* The check reports one of six states. Four mean nothing was compared, and each says why: the page kind has no record check, the page wasn't found, no records were found, or the page makes no testable statement. `incomplete` means statements were compared and a known gap is named ("Coverage incomplete: …"). Only `compared` carries no warning.
* Flags go to the editor like any other. Nothing is edited automatically.

To see what the check would compare for a live page, with no model call and no write (from `apps/web`, with `SUPABASE_URL` and a key set):

```bash
node_modules/.bin/esbuild scripts/verify-input.ts --bundle --platform=node --format=esm --packages=external --outfile=node_modules/.verify-input.mjs '--define:import.meta.env={}'
node node_modules/.verify-input.mjs /properties/2895-west-shore-parkway --page > /tmp/verify-input.json
jq '{state, not_compared_because, incomplete, page_entries, claims: [.claims[] | {id, context}], contexts: (.contexts | keys)}' /tmp/verify-input.json
```

## Rollout order

1. Run the census on production and send back `.summary`, `.unattached_minutes.totals` and `.review_sample`. Hand-check the samples.
2. If the samples hold, merge the migration (it applies on merge to `main`; it adds tables only). `apps/web/app/lib/database.types.ts` needs regenerating after it applies.
3. Rebuild a handful of named meetings with the flag, starting with the two known cases, and compare `matter_record_claims` with the pages.
4. Queue candidates, decide them by hand.
5. Only then consider a reader on the site or in the toolbar. None exists yet.

### Where step 1 stands

The first rules (`legislative-decisions-v1`) ran on production on 2026-12-31 and failed the hand check, so step 2 is held. Of 109 unlinked adoptions, 14 were not adoptions: consents to a CRD bylaw, adoption named as a deadline, and the numbers inside a bylaw's title read as bylaws. One section (42150) printed FIRST READING over a carried motion to adopt.

The v2 rules ran on 2027-01-01: 89 unlinked adoptions, 553 attached, 39 consents held back, 5 heading conflicts, 14 bylaws with more than one adoption date. The consent cases were gone. Section 42150 was still missed, and Bylaws 1596 and 1597 were reported as adopted on October 19, 2015 beside their real 2016 adoptions. The reader found no motion in the Markdown minutes of those years, which print `**Carried.**`, and motion rows 7188 and 7189 were never compared with their item titles.

The v3 rules read that layout, read motion rows under their item's title, and spread a conflict to the other record of the same step. They are tested on the stored text of section 42150 and have not been run on production. Expect the conflict count to rise and the multi-date count to fall.

Before step 2, rerun the census with v3 and check:

```bash
jq '.rule_version, .summary.unlinked_adoptions, .summary.unlinked_adoptions_with_another_adoption_date, .summary.guarded, .summary.record_conflicts' /tmp/record-census.json
jq '.record_conflicts.heading_disagrees_with_motion[:60] | map({ref, date, instruments, conflict, decided_cleanly_on})' /tmp/record-census.json
jq '[.unlinked_adoptions[], .review_sample.attached_adoptions[] | select(.instrument == "Bylaw 1596" or .instrument == "Bylaw 1597" or .instrument == "Bylaw 1481")]' /tmp/record-census.json
jq '.unattached_minutes.totals' /tmp/record-census.json
jq '.record_conflicts.adopted_at_more_than_one_meeting' /tmp/record-census.json
jq '.guarded.consent_to_another_body' /tmp/record-census.json
jq '.review_sample.unlinked_adoptions' /tmp/record-census.json
```

The heading rule has one real section behind it in this repository (42150). The parser inventory carries no headings, so its error rate is unknown until the conflict list above is read by hand. The bold and own-line outcome forms will raise `unattached_decisions`; compare the totals with the v2 run.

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
