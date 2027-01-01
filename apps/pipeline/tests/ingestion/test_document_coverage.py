import pytest

from pipeline.ingestion.document_coverage import assess_coverage


def test_union_of_physical_ranges():
    assert assess_coverage(9, [(5, 9), (1, 5), (5, 9)]).complete
    assert assess_coverage(387, [(1, 74)]).missing_ranges == ((75, 387),)
    assert assess_coverage(4, []).missing_ranges == ((1, 4),)
    assert assess_coverage(10, [(2, 2), (4, 6)]).missing_ranges == ((1, 1), (3, 3), (7, 10))


def test_impossible_ranges_never_count():
    invalid = ((1, 5), (1, None), (2, 1), (False, 3))
    result = assess_coverage(4, invalid)
    assert result.invalid_ranges == invalid and result.missing_ranges == ((1, 4),)
    assert not assess_coverage(4, [(1, 4), *invalid]).complete
    with pytest.raises(ValueError):
        assess_coverage(0, [])
