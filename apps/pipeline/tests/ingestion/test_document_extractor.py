"""Tests for pipeline.ingestion.document_extractor module.

Covers: _split_markdown_into_sections, _enforce_size_limit,
        _normalize_item_number, _resolve_agenda_item, extract_and_store_documents
"""

import fitz
import pytest

from unittest.mock import patch, MagicMock

from pipeline.ingestion.document_extractor import (
    _split_markdown_into_sections,
    _enforce_size_limit,
    _normalize_item_number,
    _resolve_agenda_item,
    extract_and_store_documents,
)


# --- _normalize_item_number ---


class TestNormalizeItemNumber:
    def test_strips_parentheses(self):
        assert _normalize_item_number("6.1a)") == "6.1a"

    def test_strips_trailing_period(self):
        assert _normalize_item_number("3.a.") == "3.a"

    def test_removes_whitespace(self):
        assert _normalize_item_number("  8 . 1 a  ") == "8.1a"

    def test_lowercases(self):
        assert _normalize_item_number("6.1A") == "6.1a"

    def test_simple_number(self):
        assert _normalize_item_number("1") == "1"

    def test_empty_string(self):
        assert _normalize_item_number("") == ""


# --- _split_markdown_into_sections ---


class TestSplitMarkdownIntoSections:
    def test_empty_string(self):
        assert _split_markdown_into_sections("") == []

    def test_none(self):
        assert _split_markdown_into_sections(None) == []

    def test_whitespace_only(self):
        assert _split_markdown_into_sections("   ") == []

    def test_no_headings_single_section(self):
        md = "This is just some text content without any headings."
        result = _split_markdown_into_sections(md)
        assert len(result) == 1
        assert result[0]["section_title"] == "Document Content"
        assert result[0]["section_order"] == 1
        assert result[0]["token_count"] > 0

    def test_with_headings_splits_correctly(self):
        md = """# Title

Some intro text.

## Background

Background information here.

## Recommendation

Staff recommends approval.
"""
        result = _split_markdown_into_sections(md)
        assert len(result) >= 2  # Preamble + at least 2 headed sections
        titles = [s["section_title"] for s in result]
        assert "Background" in titles
        assert "Recommendation" in titles

    def test_section_order_increments(self):
        md = """## First

Content 1.

## Second

Content 2.

## Third

Content 3.
"""
        result = _split_markdown_into_sections(md)
        orders = [s["section_order"] for s in result]
        assert orders == list(range(1, len(orders) + 1))

    def test_token_count_is_positive(self):
        md = "## Section\n\nSome text content here with words."
        result = _split_markdown_into_sections(md)
        assert all(s["token_count"] > 0 for s in result)


# --- _enforce_size_limit ---


class TestEnforceSizeLimit:
    def test_short_text_single_section(self):
        result = _enforce_size_limit("Title", "Short text", 8000)
        assert len(result) == 1
        assert result[0]["section_title"] == "Title"

    def test_long_text_splits_into_parts(self):
        long_text = "\n\n".join([f"Paragraph {i} " * 100 for i in range(20)])
        result = _enforce_size_limit("Report", long_text, 500)
        assert len(result) > 1
        # Check part numbering
        assert "Part 1 of" in result[0]["section_title"]

    def test_unsplittable_long_text(self):
        # Single paragraph exceeding limit
        long_text = "x" * 10000
        result = _enforce_size_limit("Title", long_text, 500)
        assert len(result) == 1  # Cannot split single paragraph


# --- _resolve_agenda_item ---


class TestResolveAgendaItem:
    def test_exact_match(self, mock_supabase):
        mock_supabase.table.return_value.execute.return_value = MagicMock(
            data=[
                {"id": 101, "item_order": "6.1a"},
                {"id": 102, "item_order": "6.1b"},
            ]
        )
        result = _resolve_agenda_item("6.1a", 42, mock_supabase)
        assert result == 101

    def test_normalized_match(self, mock_supabase):
        mock_supabase.table.return_value.execute.return_value = MagicMock(
            data=[{"id": 101, "item_order": "6.1a)"}]
        )
        result = _resolve_agenda_item("6.1a", 42, mock_supabase)
        assert result == 101

    def test_partial_item_number_is_not_identity(self, mock_supabase):
        mock_supabase.table.return_value.execute.return_value = MagicMock(
            data=[{"id": 101, "item_order": "6.1"}]
        )
        assert _resolve_agenda_item("6.1a", 42, mock_supabase) is None
        mock_supabase.table.return_value.execute.return_value.data = [{"id": 4666, "item_order": "1"}]
        assert _resolve_agenda_item("8.1.2", 42, mock_supabase) is None

    def test_no_match(self, mock_supabase):
        mock_supabase.table.return_value.execute.return_value = MagicMock(
            data=[{"id": 101, "item_order": "7.1"}]
        )
        result = _resolve_agenda_item("99.9", 42, mock_supabase)
        assert result is None

    def test_empty_string(self, mock_supabase):
        result = _resolve_agenda_item("", 42, mock_supabase)
        assert result is None

    def test_none_input(self, mock_supabase):
        result = _resolve_agenda_item(None, 42, mock_supabase)
        assert result is None

    def test_no_agenda_items(self, mock_supabase):
        mock_supabase.table.return_value.execute.return_value = MagicMock(data=[])
        result = _resolve_agenda_item("6.1", 42, mock_supabase)
        assert result is None

    def test_db_error_returns_none(self, mock_supabase):
        mock_supabase.table.return_value.execute.side_effect = Exception("DB Error")
        result = _resolve_agenda_item("6.1", 42, mock_supabase)
        assert result is None


# --- extract_and_store_documents ---


@pytest.mark.parametrize("failure", ["no_boundary", "bad_end", "provider", "empty", "success"])
def test_scan_cannot_fall_back_to_summary(tmp_path, failure, mock_supabase, caplog):
    file = tmp_path / "scan.pdf"
    with fitz.open() as doc:
        doc.new_page()
        doc.save(file)
    boundary = dict(page_start=1, page_end=2 if failure == "bad_end" else 1, type="staff_report",
                    title="Test", summary="Never substitute me for the source")
    with patch("pipeline.ingestion.pdf_store.already_extracted", return_value=False), \
         patch("pipeline.ingestion.pdf_store.publish", return_value=True) as publish, \
         patch("pipeline.ingestion.pdf_extractor.detect_boundaries", return_value=(
             [] if failure == "no_boundary" else [boundary])), \
         patch("pipeline.ingestion.pdf_extractor.extract_content") as extract:
        extract.return_value = "" if failure == "empty" else "## Report\n\nPublic source."
        if failure == "provider":
            extract.side_effect = RuntimeError("provider error")
        if failure == "success":
            result = extract_and_store_documents(file, 1, 100, mock_supabase)
            assert result["sections_created"] == result["documents_extracted"] == 1
            assert result["visual_review_pages"] == [(1, "empty")]
            assert publish.called
        else:
            with pytest.raises(RuntimeError):
                extract_and_store_documents(file, 1, 100, mock_supabase)
            assert not publish.called
        assert "visual/empty" in caplog.text


def test_split_keeps_toc_once_and_short_final_chunk(tmp_path):
    from pathlib import Path
    from pipeline.ingestion.pdf_extractor import _split_large_pdf, _merge_chunk_boundaries
    from pipeline.ingestion.pdf_validation import validate_partition
    path = tmp_path / "package.pdf"
    with fitz.open() as pdf:
        for _ in range(10):
            pdf.new_page()
        pdf.save(path)
    chunks = _split_large_pdf(str(path), max_pages=9)
    try:
        results = []
        for chunk, offset in chunks:
            with fitz.open(chunk) as pdf:
                results.append(([dict(title="TOC", page_start=1, page_end=4),
                                 dict(title="Report", page_start=5, page_end=len(pdf))], offset))
        assert len(results) == 2
        validate_partition(_merge_chunk_boundaries(results), 1, 10)
    finally:
        for chunk, _ in chunks:
            if Path(chunk) != path:
                Path(chunk).unlink()
