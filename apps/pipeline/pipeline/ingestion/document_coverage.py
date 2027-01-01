"""Physical PDF coverage, independent of model boundaries and database clients."""

from collections.abc import Iterable
from dataclasses import dataclass


@dataclass(frozen=True)
class Coverage:
    """One-based inclusive pages. Structural coverage is NOT proof of readable text."""

    missing_ranges: tuple[tuple[int, int], ...]
    invalid_ranges: tuple[tuple[int | None, int | None], ...]

    @property
    def complete(self) -> bool:
        return not self.missing_ranges and not self.invalid_ranges


def assess_coverage(
    page_count: int, ranges: Iterable[tuple[int | None, int | None]]
) -> Coverage:
    """Compare section ranges to the physical PDF. Multiple chunks may share a range.

    Malformed ranges provide no evidence, including ranges overshooting the PDF.
    Never silently clip them or extrapolate page_count from the final section.
    """
    if type(page_count) is not int or page_count < 1:
        raise ValueError("Missing or invalid physical page count")
    valid = []
    invalid = []
    for lo, hi in ranges:
        if type(lo) is int and type(hi) is int and 1 <= lo <= hi <= page_count:
            valid.append((lo, hi))
        else:
            invalid.append((lo, hi))
    missing = []
    cursor = 1
    for lo, hi in sorted(valid):
        if lo > cursor:
            missing.append((cursor, lo - 1))
        cursor = max(cursor, hi + 1)
    if cursor <= page_count:
        missing.append((cursor, page_count))
    return Coverage(tuple(missing), tuple(invalid))
