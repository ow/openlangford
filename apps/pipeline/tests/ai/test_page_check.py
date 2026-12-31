from unittest.mock import MagicMock

import pytest

from pipeline.ai.page_check import FIELDS, read_page, save


@pytest.mark.parametrize("path", ["//example.com", "/meetings/../admin", "/meetings/..", "https://example.com", "/api/search"])
def test_reject_remote_and_non_review_paths(path):
    with pytest.raises(ValueError):
        read_page(path)


@pytest.mark.parametrize("version", [None, "987"])
def test_newer_staff_write_wins(version):
    cursor = MagicMock(rowcount=0)
    with pytest.raises(RuntimeError, match="changed"):
        save(cursor, "/meetings/example", version, dict.fromkeys(FIELDS))
    sql, args = cursor.execute.call_args.args
    assert ("on conflict(path) do nothing" if version is None else "xmin::text=%s") in sql
    assert "reviewed_by" not in sql and "internal_note" not in sql
