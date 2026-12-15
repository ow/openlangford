# Manual Council minutes intake

Use this when the City supplies a minutes PDF that the normal listing-based importer did not find.

1. Verify the municipality, meeting type and date against the document and the existing meeting. Preserve existing agenda IDs, reviewed prose and recording anchors.
2. Count and verify motions against the source. Include a withdrawal or unseconded proposal as a non-vote, not a defeated motion. Record only individually named votes. Do not infer a vote from the roster or claim that the minutes themselves were adopted.
3. Process the first-page **Present**, **Absent** and **Regrets** sections separately from motions and votes. Resolve names to the active Council roster and store the source page, URL, file hash and exact roster quote using the existing attendance evidence format. Preserve reviewed rows; resolve conflicts separately. Do not infer physical attendance mode, duration or per-motion presence. Reconcile explicitly listed staff and their documented roles if needed.
4. Before calling the intake complete, run the read-only check with source-derived counts, not numbers copied from the database:

   ```bash
   cd apps/pipeline
   uv run python -m pipeline.ingestion.verify_council_intake \
     --meeting-id 991 --minutes-pdf /path/to/city-minutes.pdf \
     --source-url 'https://pub-langford.escribemeetings.com/FileStream.ashx?DocumentId=19651' \
     --expected-motions 18 --expected-named-votes 8
   ```

   Use the configured read access. Unresolved roster names, a missing or conflicting verified attendance row, and a motion/vote count mismatch exit nonzero. The totals are a completeness check, not a substitute for comparing each motion and vote with the record.
5. Check the public meeting page with a fresh request: Council attendees, Decisions, and existing deep links must still work. If any check fails, report which part is incomplete instead of declaring the intake done.
