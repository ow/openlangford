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
uv run python -m pipeline.ledger census --whole-minutes --inventory ../../research/data-integrity/2026-10-18/canonical-official-motion-inventory-v2.json
```

`--whole-minutes` joins each document's blocks in the inventory, which puts every heading back over its motion. Use it to see the heading lists on the repository's own text.

### What the report separates

| Section | Meaning | What to do with it |
| --- | --- | --- |
| `unlinked_adoptions` | The record holds a carried, unconditional adoption of a bylaw exactly one visible Matter names, and no motion filed under that Matter records it. `where` says whether a motion exists under another item or the decision is in minutes only. | Real gaps. Strandlund 2074 is `minutes_only_no_motion_row`. |
| `ambiguous_owner` | Two or more live Matters name the adopted bylaw. | An editor decides which Matter owns it. |
| `guarded` | Wording a careless reader takes for adoption and the rules did not count: a carried motion to *consider* adopting, a conditional adoption, a defeated one, and Council's consent to another body's bylaw. | Sample it to find false positives in older fixes. |
| `record_conflicts` | The record disagrees with itself: a heading that prints one stage over a carried motion for another (`heading_disagrees_with_motion`), or one bylaw adopted at two meetings (`adopted_at_more_than_one_meeting`). A conflicted step is never counted as a decision. | An editor settles each one from the signed bylaw. |
| `headings_naming_another_bylaw` | An adoption or reading whose minutes heading, or agenda item title, names only a different bylaw ("a) BYLAW NO. 1784 … (ADOPTION)" over "That Council adopt Bylaw No. 1794"). Each row prints the heading, the motion, the next heading, refs and date, and what the record holds on both numbers. `assessment` is `possible_text_loss` when the next heading skips a letter or number, `heading_and_motion_adjacent` when it follows directly, `undetermined` when there is nothing to compare. `signed_copy_corroborates_one_side` says `heading` or `motion` when a signed copy of that side's bylaw prints this step on this date and no copy here prints it for the other side. Each number also shows `signed_copy_in_corpus` and `same_step_decided_elsewhere_at_this_meeting`. | Read each one. Nothing is reassigned: the census still counts the motion as a decision on the number it prints, and it is not a conflict. Every field is a lead. `signed_copy_corroborates_one_side` corroborates that one number took the step that day; it does not settle the mismatch and is no evidence against the other number, which may have no copy in the corpus or may have taken its own step at the same meeting. An adjacent heading is a lead too, and a gap usually means lost text. |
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

Migration `supabase/migrations/20270101020000_record_ledger.sql` adds `record_claims`, `record_claim_instruments`, `matter_instruments`, `record_link_candidates`, four views and the function `record_rule_version()`. The tables have row level security on and no policy. Nothing is granted to `anon` or `authenticated`, and the views run as the reader, so a mistaken grant still returns no rows. Nothing is public and no page reads any of it.

```bash
# Read only: what is stored, how much of it counts now and why not, and which meetings to rebuild.
uv run python -m pipeline.ledger status
# Plan only: prints what would change for these meetings.
uv run python -m pipeline.ledger rebuild --meeting 193 248 --bylaws
# Write it.
RECORD_LEDGER_WRITES=1 uv run python -m pipeline.ledger rebuild --meeting 193 248 --bylaws --apply
```

A rebuild must name its meetings. There is no rebuild of everything. It replaces derived rows for that scope, changes nothing outside it, changes nothing when run twice, and never touches a link an editor accepted. Claims are written only from the database, never from a fixture or an inventory.

**A stored claim is a copy, checked on every read.** Nothing waits for a rebuild, a trigger or a job. `record_claims_current` gives each claim a `stale_reason`, and only a claim without one counts:

| `stale_reason` | What changed since the claim was derived |
| --- | --- |
| `source_changed` | The motion, minutes section or bylaw text; the agenda item title a motion was read under; a bylaw copy's number |
| `meeting_changed` | The meeting the motion or minutes are filed under |
| `meeting_date_changed` | That meeting's date |
| `not_minutes` | The document holding the section is no longer minutes |
| `source_missing` | The minutes section's document is gone. A claim whose own motion, section or bylaw row is deleted is deleted with it |
| `rule_version` | The rules. The claim was derived by rules other than the ones the database trusts |

A Matter's link to a bylaw or permit is checked the same way in `matter_instruments_current`:

| `stale_reason` | Meaning |
| --- | --- |
| `matter_text_changed` | The Matter's identifier or title is not what the link was made from. This holds for a link an editor accepted too: it is pinned to the Matter as it read at acceptance |
| `matter_merged`, `matter_hidden` | The Matter was merged away or hidden |
| `decision_not_in_force` | An editor's row whose candidate is not `accepted` now |

`matter_record_claims` joins only current links to current claims. So a corrected meeting date, a renumbered bylaw copy, an edited motion, or a Matter given another bylaw number stops showing the old evidence at once. A rebuild of the meetings `status` lists then stores the corrected reading.

**A title's parent bylaw is not the Matter's bylaw.** "Road Regulation Bylaw No. 2021, Amendment No. 1, Bylaw No. 2025" links the Matter to Bylaw 2025 only. An identifier is taken as written.

**Older rules are not trusted.** `record_rule_version()` names the one rule version whose claims count (`legislative-decisions-v4`). A claim stored under another version is `rule_version` stale. A checkout whose rules differ from the database may plan and is refused on `--apply`. Changing the rules therefore ships as a new migration that replaces the function, and every stored claim stops counting until its meeting is rebuilt. A test fails when the function and `RULE_VERSION` in the code disagree.

**The stored view is the census, stored.** Tests compare `record_claims_read` with the census row for row on the review cases: section 42125 (Bylaw 1561 stands under its own heading; the heading for Bylaw 1576 over the same motion proves nothing for 1576), motions 8283 and 8288 filed under one item (each supports only the bylaw it names), Bylaw 1891 adopted only in unattached section 11654, and 988 McCallum Road, where the notice for TUP26-0007 and the issuance of TUP20-0006 stay apart inside one Matter.

**One step recorded twice.** When a heading contradicts one record of a step, the other record of it at the same meeting is contested as well. The store keeps `conflict` only on the claim whose own heading or item title caused it. `record_claims_read` works out the contest on read, so it ends when the record that caused it changes. `matter_record_claims.other_adoption_dates` lists any other date a clean adoption of the same bylaw is recorded on; while it is not empty, no row settles the date.

**Conflicts.** A signed date that differs from the minutes is kept as two claims with two sources. Nothing picks a winner. A step whose heading in the minutes contradicts its motion is stored with `conflict` set and `decided` false, and the table refuses a conflicted claim marked decided. Consent to another body's bylaw is stored as kind `consent`.

**Cost.** Measured on a local Postgres 17 with synthetic rows at about production size (756 meetings, 9,072 motions, 7,560 sections, 2,792 Matters, 21,824 claims, 10 MB for the ledger tables): one Matter's claims 3 to 8 ms, one bylaw's claims under 1 ms, every Matter's claims 216 ms, `status` about 0.7 s, planning every meeting 5 s. The staleness check hashes each source row a query touches, so a reader should ask by Matter or by bylaw, as the investigator tools do, and not scan the whole view per request. These numbers are from synthetic text; production sections are longer and the hash cost grows with their length.

**Held.** This migration is not to be merged until a hand check of a production census sample holds (see Rollout order). It adds tables, views and one function, and changes no existing table. If `main` gains a migration with a later timestamp first, give this file a new timestamp before merging: the migrations check fails the pull request until then, and the tests find the file by name.

## Aliases and links are proposals

```bash
uv run python -m pipeline.ledger candidates --output /tmp/candidates.json          # plan
RECORD_LEDGER_WRITES=1 uv run python -m pipeline.ledger candidates --apply        # queue them
# Accepting names the evidence you read: the candidate's premise_hash, 12 characters or more.
RECORD_LEDGER_WRITES=1 uv run python -m pipeline.ledger decide --id 12 --accept --premise 3f9c1a7be210 --by owen --apply
RECORD_LEDGER_WRITES=1 uv run python -m pipeline.ledger decide --id 13 --reject --by owen --apply
RECORD_LEDGER_WRITES=1 uv run python -m pipeline.ledger revert --id 12 --by owen --apply
```

* Each candidate stores its premise in `evidence.premise`: for a link, the Matter's identifier and title, the bylaw, the Matter that owns it, how the sites match and the bylaw's first decision; for an alias, both address rows and the street list's types. `premise_hash` is its fingerprint. A Matter's last-seen date and the other Matters on the lot are shown to the reviewer and are not part of the premise.
* Accepting is refused unless the premise is the one the reviewer read and the one the record supports now. `decide --accept` runs the census again at that moment. If the census no longer proposes the candidate, or proposes it on another premise, nothing is written, whether or not `candidates --apply` ran in between. An old fingerprint cannot be replayed after the queue is refreshed.
* Accepting a `matter_instrument` candidate adds one `editor` row to `matter_instruments`, pinned to the Matter's identifier and title. The Matter then shows that instrument's decisions through the view. No motion, item or Matter is moved or merged.
* Accepting a `property_alias` candidate records the judgement only. The merge itself is the existing `merge_address` fix, which an editor approves on the page.
* `candidates --apply` brings the queue in line with the census. A pending lead the census no longer proposes is `withdrawn` and cannot be accepted; it returns to pending if it is proposed again. A pending lead's evidence and premise are refreshed.
* An accepted lead stands while the census still derives the premise it was accepted on. When the premise changes or the lead is no longer proposed, the run sets the acceptance aside: the link is removed, the journal keeps the acceptance and records `set_aside` with the premise accepted and the premise now, and the lead returns to pending or is withdrawn. It is never accepted again without an editor, also when the correction is taken back. Before that run, the view already ignores the link when the Matter's text changed, and the re-dated or edited claims when the bylaw's record changed.
* A rejected lead is never changed.
* Every decision, set-aside and revert is appended to the candidate's `journal`. `revert` removes exactly the row acceptance added and returns the lead to pending.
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

## Topic and meeting pages in the quick check

The quick Check of a topic or a meeting page asks a model whether a quoted passage proves a statement. Two gaps are closed by rule in `citation-gate.server.ts`, for every page kind.

**A record that disagrees with itself proves neither step.** Motion 7188 says "That Council adopt Bylaw No. 1596", carried, under an item title ending "(FIRST READING)". `contestedStep` refuses that passage before any model is asked, whether it is offered to support a statement, to contradict one or to ground a correction. It is exact on purpose:

* The passage's own words must take an adoption or a reading on a named bylaw, and the same record must print another stage for that bylaw over it: the item's title over a motion row, or the minutes' own heading over a motion in minutes text. The same step on the same bylaw elsewhere in that record is held to it too, so the motion row is refused when only that night's minutes print the stage.
* The statement must say a step happened (adopted, a reading, passed, approved, in force) and, if it names bylaws, name that one. "Carried" on the motion's badge, a public hearing directed in the same item, and another bylaw on the same agenda go to the model as before.
* Minutes text inside an item's records may concern other items, so it is read under its own headings and never under the item's title.
* A refused statement is searched ahead of statements the verifier merely left without a quote. If nothing clear is found it stays unverified and the coverage note names the record ("ITEM 7000 (2015-10-19): the heading over this motion says FIRST READING, and the motion under it adopts Bylaw 1596"). Nothing is flagged on the strength of either side. A clean later adoption (motion 3683 under "(ADOPTION)") still proves its own row and can still correct the earlier one.
* A motion found by a bylaw's number at another item now carries that item's title into the Studio chronology, so the same rule reads it there.

**A heading for one bylaw over a motion on another proves no step on the heading's bylaw.** On June 15, 2015 (section 42125) the minutes print "l) Bylaw No. 1576 … 2207 Millstream Rd (First Reading)" over "That Council adopt Bylaw No. 1561. Carried.", and Bylaw 1561 is also adopted under its own heading at e). Quoted as the motion alone, that passage was already refused for Bylaw 1576 as a passage about another bylaw. Quoted with its heading it named both, so a model was asked. `otherBylawHeading` (the Check) and `legislativeProof` (the investigator) now refuse it by rule for a statement that Bylaw 1576 took a step, for support, contradiction and correction. The rule is exact: the heading prints a stage and names the statement's bylaw, the adoption or reading under it names only other bylaws, and no motion in the passage names the statement's bylaw. The motion's own bylaw is untouched, so the same passage still proves that Bylaw 1561 was adopted. This is not a record conflict: the coverage note says "the heading names Bylaw 1576 and the motion under it is on Bylaw 1561", and the census lists the pair for a person.

**A passage about another bylaw or file is not a statement's proof, on topic and meeting pages too.** The address page already held every citation to this (`differentFile`, from #143): the statement's own words say which bylaw or permit file it is about, and a passage about another one of the same kind neither supports it, contradicts it nor grounds a fix. Topic and meeting statements never reached that rule, because only an address page's statements carried their own words apart from the topic title that frames them. They now do: a topic or meeting statement is its text without the label in front ("Summary of item 3236: "), which names no bylaw or file. The case that shows it is July 18, 2022: item 3236, titled for Bylaw 2025, holds motion 8283 on Bylaw 2022 and motion 8288 on Bylaw 2025, both carried. Neither motion proves a step on the other's bylaw, whichever the verifier or a search quotes, and each still proves its own: the passage's words are read before the item's title. A statement that names no bylaw or file is untouched. The investigator needed no change: it does not accept a step whose quotation lacks the bylaw number the step names.

**A carried vote the verifier was given survives a search that misses it.** The verifier could quote "That Council adopt Bylaw 1891. CARRIED." from the unattached minutes against a status of "one step from final approval", and the flag was still lost whenever the follow-up search returned nothing: only a search's citation could raise one. The verifier's own citation is now kept when it is exact (`carriedDecision`): the motion's words with its printed result, read by rule as a decision on a named bylaw or file, in one record of the statement's own, with nothing in that record printing another stage over it. It then goes to the same blind judge as a search's citation, once for the contradiction and once for the fix. A paraphrase, a passage that is not in the records, a proposal, and a carried motion that names no bylaw or file (a budget approval) are not kept; those still depend on the search.

The decision must be on the statement's own bylaw or file: the one its words name or, when they name none ("One step from final approval."), the one its topic or meeting item is about. Every step the passage takes on that bylaw must be a decision. A second motion in the same passage does not help: carried readings of Bylaw 1895 do not carry Bylaw 1891, and they do not turn a conditional, proposed or defeated adoption of Bylaw 1891 into a decision. Consent to another body's bylaw is never kept.

**A meeting page with statements left unverified reads Incomplete.** The Check stored a meeting's coverage note without the "Coverage incomplete:" prefix, so the bar said "Checked" and "No problems flagged" above a note saying statements remained unverified. Meetings now store the prefix, as topics and addresses do, and the bar reads an older note that says "remain unverified" as incomplete too. Open flags still come first: the bar asks for "Review" with the count, and the coverage note sits beside the flags.

Minutes that name two items of one meeting are printed once and pointed to from the second item. The pointer now names its section, and a statement about the second item can be proved from that text.

## Rollout order

1. Run the census on production and send back `.summary`, `.unattached_minutes.totals` and `.review_sample`. Hand-check the samples.
2. If the samples hold, merge the migration (it applies on merge to `main`; it adds tables, views and one function). `apps/web/app/lib/database.types.ts` is generated from production, so it gains these tables only after the migration applies; the types workflow then opens that change. No web code reads them, so nothing fails to compile in between.
3. Rebuild a handful of named meetings with the flag, starting with the known cases, compare `matter_record_claims` with the pages, and run `status`.
4. Queue candidates, decide them by hand.
5. Only then consider a reader on the site or in the toolbar. None exists yet.

### Where step 1 stands

The first rules (`legislative-decisions-v1`) ran on production on 2026-12-31 and failed the hand check, so step 2 is held. Of 109 unlinked adoptions, 14 were not adoptions: consents to a CRD bylaw, adoption named as a deadline, and the numbers inside a bylaw's title read as bylaws. One section (42150) printed FIRST READING over a carried motion to adopt.

The v2 rules ran on 2027-01-01: 89 unlinked adoptions, 553 attached, 39 consents held back, 5 heading conflicts, 14 bylaws with more than one adoption date. The consent cases were gone. Section 42150 was still missed, and Bylaws 1596 and 1597 were reported as adopted on October 19, 2015 beside their real 2016 adoptions. The reader found no motion in the Markdown minutes of those years, which print `**Carried.**`, and motion rows 7188 and 7189 were never compared with their item titles.

The v3 rules read that layout, read motion rows under their item's title, and spread a conflict to the other record of the same step. They are tested on the stored text of section 42150.

The v3 rules ran on 2027-01-01: 93 unlinked adoptions (one with another adoption date), 28 conflicting records, 8 bylaws with more than one adoption date, 10,885 decisions in 4,169 unattached sections and 198 unread outcomes. Motions 7188 and 7189 and section 42150 were reported as conflicts; Bylaw 1597 stands on February 15, 2016 (motion 303) and Bylaw 1596 on May 16, 2016 (motion 3683); Bylaw 1481 stands on October 7, 2013.

The checks to repeat on each run:

```bash
jq '.rule_version, .summary.unlinked_adoptions, .summary.unlinked_adoptions_with_another_adoption_date, .summary.guarded, .summary.record_conflicts' /tmp/record-census.json
jq '.record_conflicts.heading_disagrees_with_motion[:60] | map({ref, date, instruments, conflict, decided_cleanly_on})' /tmp/record-census.json
jq '[.unlinked_adoptions[], .review_sample.attached_adoptions[] | select(.instrument == "Bylaw 1596" or .instrument == "Bylaw 1597" or .instrument == "Bylaw 1481")]' /tmp/record-census.json
jq '.unattached_minutes.totals' /tmp/record-census.json
jq '.record_conflicts.adopted_at_more_than_one_meeting' /tmp/record-census.json
jq '.guarded.consent_to_another_body' /tmp/record-census.json
jq '.review_sample.unlinked_adoptions' /tmp/record-census.json
```

### Which headings conflict falsely

Before the heading rule was given to the quick Check it was measured on the text in this repository (kept as `test_stage_headings_over_the_inventory_conflict_only_where_the_minutes_do` in `apps/pipeline/tests/ledger/test_census.py`). The parser inventory (`research/data-integrity/2026-10-18/canonical-official-motion-inventory-v2.json`) keeps the text after each outcome, which is the heading over the next motion, and `remaining-source-reconciliation-census.json` keeps 2,746 stored motions with their item titles.

| Source | Adoption or reading claims under a printed stage | Conflicts under v3 | False |
| --- | --- | --- | --- |
| Native minutes, 4,660 motions | 1,149 | 5 | 2 |
| Stored motion rows under item titles | 492 | 0 | 0 |

The three real ones are May 2, 2016: "(ADOPTION)" over carried motions that give Bylaws 1628, 1629 and 1630 first reading. The two false ones are fixed in `legislative-decisions-v4`, in both rule sets, with the real text as shared fixtures:

* A scan joined the words in "(SECOND, THIRD READINGS ANDADOPTION)" over a motion that gives the readings and adopts (Bylaw 2058, September 6, 2022). The heading is now read as printing adoption.
* A heading for Bylaw 2138 "(ADOPTION)" sat over a motion on Bylaw 2139 (August 21, 2023; item 12.4 is missing from the text). A heading that names only other bylaws is no longer compared with the motion.

Nineteen motions that rescind a reading under a stage heading, and fifteen stored motions that give a reading "as amended" or a "new" reading, raise no conflict. Sixteen stored titles print the stage on a later line; the quick Check prints a title's first line only, so those are not compared.

Seven native motions sit under a heading that names only another bylaw. The rules cannot tell a misprint from lost text, and three of the seven are lost text, so these are not conflicts and no decision is moved. The census lists them for a person instead (`headings_naming_another_bylaw`, `record-census-v5`):

| Meeting | Heading names | Motion names | What the numbering shows |
| --- | --- | --- | --- |
| 2016-11-07 (118) | Bylaw 1591 | Bylaw 1625 | Possible text loss: heading a), next heading c) |
| 2017-01-16 (138) | Bylaw 1580 | Bylaw 1664 | Possible text loss: heading a), next heading d) |
| 2023-08-21 (253) | Bylaw 2138 | Bylaw 2139 | Possible text loss: heading 12.3, next heading 12.5 |
| 2019-04-01 (120) | Bylaw 1784 | Bylaw 1794 | Heading and motion adjacent: a) then b) |
| 2019-11-18 (133) | Bylaw 1876 | Bylaw 1848 | Heading and motion adjacent: c) then d), page break between |
| 2020-08-17 (345) | Bylaw 1885 | Bylaw 1855 | Heading and motion adjacent: c) then d), page break between |
| 2017-04-03 (53) | Bylaw 1682 | Bylaw 1672 | Undetermined: last bylaw of the section |

Each number's entry also lists `same_step_decided_elsewhere_at_this_meeting`: the same step on that number under a heading of its own that night. In section 42125 the motion under l) names Bylaw 1561, which is adopted under e) and in motions 7170 and 7171, so the row shows a repeated motion under Bylaw 1576's heading and no step for Bylaw 1576. That row is `undetermined` by its lettering, because l) is the last heading of the section.

The inventory has no bylaw copies, so no signed copy corroborates either side of the seven here. On production the list also reads stored motion rows under their item titles (motion 1385 is one: title Bylaw 1876, motion Bylaw 1848), and compares both numbers with the signed copies.

A signed copy on one side is corroboration of that side and a lead, never a settlement. On production one row has it: motion 8283 (July 18, 2022) rescinds and re-reads Bylaw 2022 and is filed under item 3236, whose title names Bylaw 2025. The signed copy of Bylaw 2022 prints those readings on that date. That says nothing against Bylaw 2025: the corpus holds no signed copy of it (`signed_copy_in_corpus` is false), and its own three readings carried the same night in motion 8288 under the same item (`same_step_decided_elsewhere_at_this_meeting`). The mismatch there is a motion filed under the wrong agenda item, which only a person reading the minutes can confirm. The field was named `signed_copy_supports`, and the summary count `signed_copy_settles`, in `record-census-v4`.

Before step 2, rerun the census (`record-census-v5`, rules v4). Expect a few fewer heading conflicts, the new list, and no other change:

```bash
jq '.census_version, .rule_version, .summary.record_conflicts, .summary.headings_naming_another_bylaw' /tmp/record-census.json
jq '.headings_naming_another_bylaw | map({ref, date, assessment, signed_copy_corroborates_one_side, heading_names, motion_names, heading_source, heading, motion, next_heading})' /tmp/record-census.json
jq '.headings_naming_another_bylaw | map(select(.signed_copy_corroborates_one_side != null)) | map({ref, date, signed_copy_corroborates_one_side, heading_bylaws_in_the_record, motion_bylaws_in_the_record})' /tmp/record-census.json
```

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
