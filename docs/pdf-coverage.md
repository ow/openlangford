# PDF extraction, coverage and retries

A registered file, an embedded chunk and a complete PDF are different things.
The unit of publication is **one PDF**, not a meeting. The source row can exist before extraction.
Other PDFs and meeting records survive a failure. Do not delete and re-insert cited sections.

## Runtime

- Use the same Supabase project for the service client and the direct Postgres transaction
  (`DATABASE_URL` with the project host or pooler username, or the pipeline's
  `SUPABASE_URL` + `SUPABASE_DB_PASSWORD` fallback). A missing or mismatched target fails before model work.
- Boundary windows must cover each physical page once. An exception, missing range, overrun,
  overlap or empty window is a failed attempt, not permission to publish a prefix. Never infer
  the page count from the last answer. A text failure never triggers a switch to paid PDF reading.
- Document extraction still uses the existing **document** model configuration. This is separate
  from meeting extraction and review. The bundled local text provider does not support native PDF calls.
  Low-text scans can invoke the configured PDF stage; do **not** use bulk extraction as a free audit.
  Existing local Markdown fallback for complete native text is not the boundary detector.
- On macOS, mixed packets already going through the text extractor get local
  Vision transcription of low-text pages with a large raster image before
  boundary detection. The configured model stage does not change. Recovered
  text is contact-filtered and the raw scan is not uploaded as an illustration.
  Image-only documents retain their prior route. A failed Vision invocation
  aborts before publication; a page with little recognized prose remains a
  visual review candidate. Historical gaps use the separate, explicitly
  reviewed [recovery process](historical-pdf-recovery.md).
- Content must exist for each child. Summary-only fallback is disabled. Blank, scanned or
  image-dominant pages are logged for visual review, not certified as readable. Physical span
  validation does not guarantee verbatim transcription, address recognition or semantic completeness.
- All model and object-store work precedes the short database transaction. Each new document's
  children, sections and image links commit together after locking and rechecking source identity
  and prior rows. Optional images can be unavailable; the warning is separate from page coverage.
  Retries reuse source-scoped image keys. An aborted transaction can leave unreferenced objects;
  never delete keys referenced by an existing version.
- eSCRIBE attachment exclusions still apply. A unique normalized agenda number can attach a
  document; a substring cannot. Ambiguous references stay unresolved for separate reconciliation.

## When an attempt fails

1. Inspect the document ID, physical range and cause. For temporary generation, storage or
   database errors, retry that meeting's extraction job after fixing the cause. For minutes,
   retry the ingest job with those source files. For an eSCRIBE attachment, retry that
   meeting's attachment stage. The failed PDF is computed from the start; complete siblings
   are checked and skipped. Prior progress files determine queue order, not proof of coverage.
2. Existing partial children, unparented native sections, conflicting links, changed source bytes
   and impossible extents require **reviewed additive repair**. They do not trigger deletion,
   automatic inference or broad replacement, even with `--force`. Image re-extraction that
   deletes children is retired. Repeatedly retrying a held historical PDF will not repair it.
3. For an archive repair, compare physical pages against the union of existing ranges using
   `assess_coverage`. Prefer local native text with source/page hashes and contact redaction.
   Separately inventory image-only pages for local OCR, verify plan/map evidence visually,
   and reconcile missing or incorrect links against the agenda and the cited page. Check for
   duplicate source copies before re-embedding. Any model-based linking and re-embedding are
   separate, explicitly budgeted steps. Do not turn correspondence addresses into project sites.
4. Check both unexpected gaps and text quality on a known sample. Retain receipts keyed by
   source hash, section IDs, review state and page number. Re-run search and verify the actual
   meeting link, not just the existence of a match elsewhere in the archive.

## Offline tests

Use the pipeline's pytest environment. The PostgreSQL tests use an explicit empty throwaway
server only: `PDF_TEST_DATABASE_URL` must point to a `pdf_coverage_disposable` database on
`127.0.0.1` with permission to create fresh disposable databases. CI uses its ephemeral
ledger container. Discard the entire test server afterwards. No inference, uploads or hosted
writes are required for this suite.

```sh
cd apps/pipeline
python -m pytest --no-cov tests/ingestion/test_{pdf_store,document_coverage,document_extractor,local_pdf_package}.py \
  tests/orchestrator/test_document_source_fallback.py
```
