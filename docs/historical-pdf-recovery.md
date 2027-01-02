# Recovering missing pages of an existing historical PDF

A page range in an extracted report is not proof that every page of the original
was extracted. Some large agendas had only their first window processed. The
additive recovery tool inventories physical gaps **and** separately flags
text-rich pages inside recorded ranges whose native wording has very little
overlap with existing searchable sections. It does not infer that a low overlap
means the record is wrong.

This is separate from the normal importer and the empty-document catch-up.
Do not rerun the destructive document extractor for an existing partial packet.
Recover the searchable primary record first; preserve original section IDs,
manual evidence, existing document links, and original PDF bytes.

## 1. Read-only audit, private staging

From `apps/pipeline`, using the existing pipeline environment:

```sh
umask 077
uv run python -m pipeline.backfill.historical_pdf_recovery audit \
  --env-file /path/to/repository/.env --project-ref YOUR_PROJECT_REF \
  --archive-root /path/to/repository/archive --documents 123 456 \
  --staging-dir /private/new-recovery-directory
```

Always select specific document IDs. The directory must be new. Audit connects
with a read-only database transaction, validates municipality and archive
identity (catalog SHA-256, official source URL, physical PDF page count), and
compares **inclusive physical one-based PDF ranges** against current sections.
An absent catalog hash/URL is held, not treated as a checksum mismatch or a new
document. An alias with the same URL/bytes in the same meeting is held for
identity review. A reprint of identical text in a *different* meeting can still
be an independent citation.

The inventory does not copy PDF contents or contact details. It includes
source and database snapshot hashes, actual missing ranges, invalid ranges,
page text hashes, native text counts, approximate five-word overlap with the
existing searchable sections and the document's whole-file text, exact duplicate
indicators within the same file, and proposed privacy redaction offsets. Low
overlap is a diagnostic only; exact page text already in a same-file searchable
section is held rather than reinserted. A full-text blob already containing a
page does **not** make it a searchable page-level section.

The stage is mode 0700, and its files are mode 0600. Each auditable document has
private literal `page-NNNN.txt` files for gaps and suspect covered pages, plus a
locator for the untouched official PDF. The raw staged files can contain
residents' personal information; **do not commit, upload, email, or share them**.
Only aggregate counts/status are emitted to stdout.

Native text is a source transcription, not a complete semantic extraction.
`sparse`, `scanned_or_image`, and `visual_or_map_review` distinguish pages
needing visual/OCR review; the visual label is an engineering diagnostic, not
proof that a page is a map. By default audit makes no images, OCR, analyses or model calls. It neither changes existing data nor labels such pages complete.

### Recover scanned pages on a Mac

For an uncovered scan in a mixed packet, add an explicit physical page to the
audit above, e.g. `--documents 136 --ocr-page 136:118 --ocr-page 136:127`.
Use a **new** staging directory. Only missing image-dominant or sparse pages
are eligible. Native, already covered and blank pages cannot be replaced.
Vision runs locally using the Swift toolchain. An unavailable engine, unreadable
result or bad page selection holds that document, never silently accepts part
of it. The original native text stays in `page-NNNN.txt`. The proposed text is
in `page-NNNN.ocr.txt`; both are private, and neither is a writable input to
the importer.

Compare the transcription to the physical page, especially numbers, names,
layout, contact blocks and signatures. Leave low-quality pages excluded. For a
verified page only, remove its number from `exclude_pages`, set
`include_visual_text` to true and map its page number as a string in
`reviewed_ocr` to the exact `ocr.text_sha256` from that page in the inventory.
Redaction offsets refer to the OCR text on that page. The normal privacy,
boundary and link review rules still apply. The receipt binds the original,
physical page, renderer, helper, Vision revision, pixels and transcription.
Prepare and apply independently re-render and recognize selected scans and
refuse drift. The section title identifies OCR. Searchable text does not imply
that the original image or map was interpreted.

## 2. Review ranges, privacy and optional logical report boundaries

Copy `review-template.json` to a private local review file. The template
contains range digests over the original page hashes, defaults every privacy
review to false, and initially excludes unusable/sparse/visual and exact duplicate
pages. It is permissible to split a range into shorter ranges and calculate a
new `pages_sha256` with `page_digest` from the corresponding inventory page
entries. You can approve many pages together, but only after inspecting all
their pages, including visual context. Don't mark a whole packet as approved
based on a clean-looking sample.

For each range:

* Inspect physical PDF pages and staged text. Set `privacy_reviewed: true`
  only after checking the full range for private mailing/return addresses,
  contact details, handwritten signatures and other personal information.
  `exclude_pages` holds any pages not suitable for native text.
* Existing letter privacy policy supplies **minimum** redactions of likely
  phone, email, postal and standalone address lines; it cannot identify all
  private details. Add `extra_redactions` as a mapping from the physical
  page number (JSON string) to half-open Unicode character offsets
  `[[start,end], ...]` in its *literal staged text*. The release function
  removes these spans, merges overlaps and inserts `[redacted]` markers;
  no paraphrase, arbitrary replacement text or contact details from the
  original are put in the manifest. Inspect the actual projected release with
  `release_text(staged_text, extra_offsets)`. If privacy or readability
  cannot be confidently checked, exclude the page. A staff report's standalone
  **public subject address** can be recovered instead of accidentally scrubbed:
  add an exact `public_address_exceptions` entry for its page containing
  `start`, `end`, `reviewed: true`, and `public_subject_rationale`.
  This exception is limited to the exact standalone address span independently
  verified as the subject, never a resident's contact/return address.
  Other mandatory redactions and extra redactions still win.
* `include_visual_text: true` acknowledges that verified native text on a
  visual/sparse page is worth retrieving, **not** that its drawing, scan,
  table, or image has been completely interpreted. Unreadable or blank
  pages remain held. Use the reviewed OCR workflow above for legible scans.
  Do not claim image or map coverage from the resulting transcription.
* `include_covered_text: true` is required for the separate suspicious
  covered-page ranges. Verify the apparent omission independently; never
  treat the five-word overlap as a hard semantic truth gate.
* Optionally add `boundaries` for independently reviewed distinct logical
  reports, each with `document_id`, physical `first`/`last`,
  `boundary_reviewed: true`, a literal public source `title`, and
  `document_type`. The boundary must be in the reviewed range and cannot
  overlap an existing extracted document or another proposed boundary. No
  summary/key facts are invented. A fragment of an existing report stays
  unbound rather than being represented as a fabricated whole report.
* Keep `agenda_item_id: null` unless an actual same-meeting relationship was
  independently verified. For a manual link, include `agenda_link_review`
  with `reviewed: true`, nonempty `rationale`, physical `page`,
  `start`/`end` offsets in the **redacted release text**, and
  `quote_sha256` of those exact literal characters. This verifies provenance
  and binding, not whether two strings happen to be equal. The item must
  exist in the same meeting; the operator judges actual semantic association.
  No agenda link is inferred from adjacency, a guessed heading, or a fuzzy match.
* Set `allow_unbound_source: true` explicitly to release pages without a
  reviewed logical child. These pages remain citeable by physical page and
  stable section ID (the existing keyword and hybrid search query joins
  sections directly to documents and meetings). The frontend also shows
  unparented sections. They intentionally do not fake a logical report or
  semantic coverage. Prefer reviewing logical boundaries before release, and
  retain the private stage to enable that higher-quality extraction. Future
  upgrading of an already released unbound page must attach its existing
  section IDs to reviewed reports, not delete/re-extract the page; this CLI
  does not yet perform that relinking.

An optional draft boundary pass can be used with the existing **local Glimmer**
review configuration; it requires explicit local provider/model and refuses
paid or remote fallbacks. It reads the stage and sends all literal page text
for the selected window (with minimum redactions). Select a document and a
manageable physical range. A model can propose report boundaries; missing or
overlapping boundaries remain unresolved. It cannot approve privacy, invent
a link, or make writes.

```sh
REVIEW_AI_PROVIDER=ollama REVIEW_AI_MODEL=muse-glimmer-1.5:latest \
uv run python -m pipeline.backfill.historical_pdf_recovery suggest-boundaries \
  --project-ref YOUR_PROJECT_REF --archive-root /path/to/repository/archive \
  --staging-dir /private/new-recovery-directory --documents 123 \
  --first 41 --last 70 --report /private/new-recovery-directory/boundaries-draft.json
```

Keep the draft private. Fold reviewed suggestions into the review file, not an
automatically applied manifest. Use the original PDF to resolve boundaries at
window edges. Long windows that exceed the actual local model's context fail
rather than silently clipping the evidence.

## 3. Read-only prepare

```sh
uv run python -m pipeline.backfill.historical_pdf_recovery prepare \
  --env-file /path/to/repository/.env --project-ref YOUR_PROJECT_REF \
  --archive-root /path/to/repository/archive \
  --inventory /private/new-recovery-directory/inventory.json \
  --review /private/new-recovery-directory/review.json \
  --report /private/new-recovery-directory/reviewed-manifest.json
```

Prepare re-audits only the selected documents against a fresh read-only snapshot.
It validates exact source/target hashes, selected pages, review decisions, all
redactions, nonoverlapping report boundaries and source-grounded agenda-link
proof. The generated manifest contains exact write plans and text digests, not
page content. Share only aggregate counts and reviewed public facts, not the
private working manifest. Unrelated writes outside the selected sources do not
invalidate the reviewed plan; changed source bytes or existing evidence do.

## 4. Explicitly reviewed apply, verify, rollback

Only after the owner reviews the exact prepared manifest and authorizes the
write:

```sh
uv run python -m pipeline.backfill.historical_pdf_recovery apply \
  --env-file /path/to/repository/.env --project-ref YOUR_PROJECT_REF \
  --archive-root /path/to/repository/archive \
  --manifest /private/new-recovery-directory/reviewed-manifest.json \
  --reviewed-sha256 EXACT_PREPARED_MANIFEST_SHA256 \
  --report /private/new-recovery-directory/receipt.json
```

Apply regenerates the plan before taking write locks, rechecks the source and
catalog under nonblocking locks, inserts only reviewed new sections and optional
new logical documents in one transaction, and attaches a hash-only receipt
to the corresponding meetings. Existing rows, `documents.full_text`, section
IDs, and embeddings are untouched. A new section retains the original
`document_id`, precise physical `page_start` and `page_end`, source page
title and literal content (apart from reviewed privacy redactions). New
sections immediately enter native full-text search; ordinary later indexing
can embed their content. No embeddings are requested by the recovery command.

Use `verify` with the same manifest/scope/digest to check receipt and committed
row fingerprints in a read-only session. If the client loses its connection
during commit, **verify before retrying**. Reapplying an intact receipt is a
no-op; changed inserted records require reconciliation.

If specifically authorized and no later citation or dependent record uses
the inserted rows, `rollback` with the same manifest/scope/digest is a
transactional surgical undo. It discovers inbound foreign keys and refuses to
cascade/nulled-link any citation or other dependent record. It checks exact
inserted row fingerprints and surviving source identity (background embeddings may have changed) and
leaves a rolled-back receipt; replaying that manifest cannot recreate them.
External saved URLs or non-FK references are not discoverable by the database,
so review the site's usage before authorizing rollback. The original PDF,
catalog record, legacy sections and logical documents are never removed.
