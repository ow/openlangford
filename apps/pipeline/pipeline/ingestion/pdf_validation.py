"""An exact partition of physical pages is required before any PDF publication."""

from pipeline.ingestion.document_coverage import assess_coverage


class IncompletePDF(RuntimeError):
    """Retryable extraction failure, or an existing source requiring review."""


def validate_partition(boundaries: list[dict], start: int, end: int) -> None:
    """Boundaries, unlike text chunks, must be an exact partition of the requested pages."""
    coverage = assess_coverage(end - start + 1, (
        (b["page_start"] - start + 1, b["page_end"] - start + 1)
        for b in boundaries
    ))
    if not coverage.complete:
        missing = [(a + start - 1, b + start - 1) for a, b in coverage.missing_ranges]
        raise IncompletePDF(f"window {start}-{end}: missing pages {missing}, "
                            f"invalid extents: {len(coverage.invalid_ranges)}")
    cursor = start
    for b in boundaries:
        if b["page_start"] != cursor:
            raise IncompletePDF(f"window {start}-{end}: overlapping boundaries near page {cursor}")
        cursor = b["page_end"] + 1
