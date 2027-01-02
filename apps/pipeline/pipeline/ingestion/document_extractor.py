"""
Document extraction orchestrator.

Coordinates provider-selected boundary detection/content extraction,
PyMuPDF image extraction, and database insertion for agenda PDFs.

Replaces the old PyMuPDF font-analysis document_chunker.py as the
primary extraction path.
"""

import logging
import re

logger = logging.getLogger(__name__)


def extract_and_store_documents(
    pdf_path: str,
    document_id: int,
    meeting_id: int,
    supabase,
    municipality_id: int = 1,
    agenda_item_id: int | None = None,
) -> dict:
    """Prepare and atomically publish one complete PDF. Never replace earlier rows."""
    from pipeline.ingestion import pdf_extractor, pdf_store
    from pipeline.ingestion.pdf_validation import IncompletePDF, validate_partition
    from pipeline.ingestion.image_extractor import assign_images_by_number, extract_images, upload_images_to_r2
    from pipeline.ingestion.letter_privacy import scrub
    from pipeline.ingestion.local_context_extractor import (
        detect_boundaries_from_package, extract_content_from_package, package_needs_pdf_fallback,
    )
    from pipeline.ingestion.local_pdf_package import build_pdf_package
    from pipeline.ingestion.page_ocr import enrich_mixed_packet

    src = pdf_store.Source.read(document_id, meeting_id, municipality_id, pdf_path)
    skipped = dict(already_extracted=True, boundaries_found=0, documents_extracted=0,
                   sections_created=0, images_extracted=0)
    if pdf_store.already_extracted(supabase, src):
        return skipped

    package = build_pdf_package(pdf_path)
    if [p.page_number for p in package.pages] != list(range(1, src.pages + 1)) or package.page_count != src.pages:
        raise IncompletePDF(f"PDF {document_id}: physical page count mismatch")
    weak = [(p.page_number, p.quality.label) for p in package.pages
            if p.quality.label in {"empty", "scanned_or_ocr_needed", "image_dominant"}]
    if weak:
        logger.warning("PDF %d: visual/empty pages require separate text review: %s", document_id, weak)
    recovered = enrich_mixed_packet(package)

    def public_images(first, last):
        # Keep the same filtered sequence at prompt and upload time.
        return [img for img in extract_images(pdf_path, first, last) if img.get("page") not in recovered]

    if package.has_usable_text:
        boundaries = detect_boundaries_from_package(package)
    else:
        # Preserve the configured scan path. Never switch providers on a failed window.
        boundaries = pdf_extractor.detect_boundaries(pdf_path)
    boundaries.sort(key=lambda b: b["page_start"])
    validate_partition(boundaries, 1, src.pages)

    prepared = []
    for boundary in boundaries:
        lo, hi = boundary["page_start"], boundary["page_end"]
        title = boundary["title"]
        item = agenda_item_id
        if item is None and boundary.get("agenda_item"):
            item = _resolve_agenda_item(boundary["agenda_item"], meeting_id, supabase)
        letter = boundary["type"] == "correspondence"

        def clean(text):
            return scrub((text or "").replace("\x00", ""), address_lines=letter)[0].strip()

        # Never re-publish embedded contact blocks or raw scans from correspondence.
        images = [] if letter else public_images(lo, hi)
        if package_needs_pdf_fallback(package, lo, hi):
            markdown = pdf_extractor.extract_content(pdf_path, lo, hi, title, images=images or None)
        else:
            markdown = extract_content_from_package(package, lo, hi, title, images=images or None)
        sections = _split_markdown_into_sections(clean(markdown))
        if not sections:
            raise IncompletePDF(f"PDF {document_id}: no usable content for pages {lo}-{hi}; retry or review scan")
        boundary = {**boundary, "title": clean(title) or "Document",
                    "summary": clean(boundary.get("summary")) or None,
                    "key_facts": [v for v in map(clean, boundary.get("key_facts") or []) if v]}
        prepared.append(dict(boundary=boundary, item=item, sections=sections))

    if pdf_store.sha256(src.path) != src.digest:
        raise IncompletePDF(f"PDF {document_id}: file changed during generation")
    # Don't keep every image in a large agenda resident while generating text.
    # Upload outside the transaction; a retry reuses the same source-scoped keys.
    for plan in prepared:
        b = plan["boundary"]
        plan["images"] = []
        if b["type"] == "correspondence":
            continue
        images = public_images(b["page_start"], b["page_end"])
        local_sections = [dict(section_id=s["section_order"], section_text=s["section_text"])
                          for s in plan["sections"]]
        kept = assign_images_by_number(local_sections, images)
        if kept:
            key = f"pdf-{src.document_id}-{src.digest}-{b['page_start']}"
            plan["images"] = upload_images_to_r2(kept, meeting_id, key)
            if len(plan["images"]) < len(kept):
                logger.warning("PDF %d: %d optional image(s) not uploaded", document_id, len(kept)-len(plan["images"]))
    if not pdf_store.publish(src, prepared):
        return skipped
    return dict(already_extracted=False, boundaries_found=len(boundaries), documents_extracted=len(prepared),
                sections_created=sum(len(p["sections"]) for p in prepared),
                images_extracted=sum(len(p["images"]) for p in prepared), visual_review_pages=weak)


def _split_markdown_into_sections(
    markdown: str, max_chars: int = 8000
) -> list[dict]:
    """Split the model's markdown output into sections at ## heading boundaries.

    If no headings found, uses the entire content as a single section.
    Sections exceeding max_chars get split at paragraph boundaries with
    "Part N of M" suffix on title.

    Returns list of dicts: {section_title, section_text, section_order, token_count}
    """
    if not markdown or not markdown.strip():
        return []

    # Split at ## headings
    # Pattern matches lines starting with ## (but not ### which is a sub-heading)
    parts = re.split(r"(?m)^## ", markdown)

    sections = []

    if len(parts) <= 1:
        # No ## headings found — treat entire content as single section
        text = markdown.strip()
        if text:
            sections_from_text = _enforce_size_limit(
                "Document Content", text, max_chars
            )
            sections.extend(sections_from_text)
    else:
        # First part is content before the first ## (if any)
        preamble = parts[0].strip()
        if preamble:
            sections_from_preamble = _enforce_size_limit(
                "Introduction", preamble, max_chars
            )
            sections.extend(sections_from_preamble)

        # Remaining parts each start with heading text
        for part in parts[1:]:
            lines = part.split("\n", 1)
            heading = lines[0].strip()
            body = lines[1].strip() if len(lines) > 1 else ""

            # Full section text includes heading context
            full_text = f"## {heading}\n\n{body}" if body else f"## {heading}"

            if full_text.strip():
                sections_from_heading = _enforce_size_limit(
                    heading, full_text, max_chars
                )
                sections.extend(sections_from_heading)

    # Assign section_order (1-indexed)
    for i, section in enumerate(sections):
        section["section_order"] = i + 1

    return sections


def _enforce_size_limit(
    title: str, text: str, max_chars: int
) -> list[dict]:
    """Enforce size limit on a section, splitting at paragraph boundaries if needed.

    Returns list of section dicts (usually 1, but multiple if text exceeds max_chars).
    """
    if len(text) <= max_chars:
        return [{
            "section_title": title,
            "section_text": text,
            "section_order": 0,  # Will be reassigned
            "token_count": int(len(text.split()) * 1.3),
        }]

    # Split at paragraph boundaries (double newline)
    paragraphs = re.split(r"\n\s*\n", text)

    chunks = []
    current_chunk = []
    current_len = 0

    for para in paragraphs:
        para = para.strip()
        if not para:
            continue

        para_len = len(para)

        if current_len + para_len + 2 > max_chars and current_chunk:
            chunks.append("\n\n".join(current_chunk))
            current_chunk = [para]
            current_len = para_len
        else:
            current_chunk.append(para)
            current_len += para_len + 2  # +2 for \n\n separator

    if current_chunk:
        chunks.append("\n\n".join(current_chunk))

    if len(chunks) <= 1:
        # Could not split meaningfully
        return [{
            "section_title": title,
            "section_text": text,
            "section_order": 0,
            "token_count": int(len(text.split()) * 1.3),
        }]

    total = len(chunks)
    return [
        {
            "section_title": f"{title} - Part {i + 1} of {total}",
            "section_text": chunk,
            "section_order": 0,  # Will be reassigned
            "token_count": int(len(chunk.split()) * 1.3),
        }
        for i, chunk in enumerate(chunks)
    ]


def _resolve_agenda_item(
    agenda_item_str: str, meeting_id: int, supabase
) -> int | None:
    """Resolve the model's agenda_item string to an agenda_item_id.

    Given a string like "6.1a", "3.a)", "8.1a)", finds the matching
    agenda_item row for this meeting.

    Returns agenda_item_id or None if no match.
    """
    if not agenda_item_str:
        return None

    try:
        result = (
            supabase.table("agenda_items")
            .select("id, item_order")
            .eq("meeting_id", meeting_id)
            .execute()
        )
        agenda_items = result.data or []
    except Exception as e:
        logger.warning("Failed to fetch agenda items for meeting %d: %s", meeting_id, e)
        return None

    if not agenda_items:
        return None

    # Normalize the input string
    normalized_input = _normalize_item_number(agenda_item_str)

    # A substring ("1" in "8.1.2") is not a parent relationship. Leave
    # ambiguous numbers to the separate agenda relinker.
    matches = [ai["id"] for ai in agenda_items if normalized_input
               and _normalize_item_number(ai.get("item_order") or "") == normalized_input]
    return matches[0] if len(matches) == 1 else None


def _normalize_item_number(s: str) -> str:
    """Normalize an item number for matching.

    Strips parentheses, periods, trailing dots, whitespace.
    Examples: "6.1a)" -> "6.1a", "3.a)" -> "3.a", "8.1a" -> "8.1a"
    """
    s = s.strip()
    s = s.rstrip(".)").lstrip("(")
    s = re.sub(r"\s+", "", s)
    s = s.lower()
    return s
