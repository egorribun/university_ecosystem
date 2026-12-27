"""Behavioral tests for app/utils/pagination.py.

Covers encode_datetime_cursor, decode_datetime_cursor,
and encode_ranked_datetime_cursor.
"""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta, timezone

import pytest

from app.utils.pagination import (
    decode_datetime_cursor,
    encode_datetime_cursor,
    encode_ranked_datetime_cursor,
)

# ---------------------------------------------------------------------------
# encode_datetime_cursor / decode_datetime_cursor
# ---------------------------------------------------------------------------


def test_encode_decode_datetime_cursor_roundtrip():
    now = datetime(2025, 6, 15, 12, 30, 45, 123456, tzinfo=UTC)
    secondary = "abc-123"
    cursor = encode_datetime_cursor(now, secondary)
    result = decode_datetime_cursor(cursor)
    assert result is not None
    decoded_dt, decoded_id = result
    assert decoded_dt == now
    assert decoded_id == secondary


def test_encode_datetime_cursor_naive_datetime():
    """Naive datetime should be treated as UTC."""
    naive = datetime(2025, 1, 1, 0, 0, 0)
    cursor = encode_datetime_cursor(naive, "id-1")
    result = decode_datetime_cursor(cursor)
    assert result is not None
    decoded_dt, _ = result
    assert decoded_dt.tzinfo == UTC


def test_decode_datetime_cursor_none_returns_none():
    assert decode_datetime_cursor(None) is None


def test_decode_datetime_cursor_empty_returns_none():
    assert decode_datetime_cursor("") is None


def test_decode_datetime_cursor_invalid_format_returns_none():
    assert decode_datetime_cursor("not-a-cursor") is None


def test_decode_datetime_cursor_non_integer_timestamp_returns_none():
    assert decode_datetime_cursor("notanumber:secondary") is None


def test_decode_datetime_cursor_rejects_empty_secondary_id():
    """A cursor without its tie-breaker must not reach repository UUID casting."""
    assert decode_datetime_cursor("0:") is None


def test_decode_datetime_cursor_accepts_epoch_with_valid_secondary_id():
    cursor = f"0:{uuid.UUID(int=1)}"

    result = decode_datetime_cursor(cursor)

    assert result == (datetime(1970, 1, 1, tzinfo=UTC), str(uuid.UUID(int=1)))


def test_encode_datetime_cursor_int_secondary():
    now = datetime.now(UTC)
    cursor = encode_datetime_cursor(now, 99)
    result = decode_datetime_cursor(cursor)
    assert result is not None
    _, secondary = result
    assert secondary == "99"


# ---------------------------------------------------------------------------
# paginate_cursor
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("moment", "expected"),
    [
        (
            datetime(2025, 1, 1, 3, 0, 0, 1, tzinfo=timezone(timedelta(hours=3))),
            "1735689600000001:row",
        ),
        (datetime(1970, 1, 2, 0, 0, 0, 5), "86400000005:row"),
        (
            datetime(9999, 12, 31, 23, 59, 59, 999999, tzinfo=UTC),
            "253402300799999999:row",
        ),
    ],
    ids=["other-offset", "naive-is-utc", "microseconds-of-a-far-date"],
)
def test_datetime_cursor_holds_exact_microseconds_of_the_instant(moment, expected):
    assert encode_datetime_cursor(moment, "row") == expected


@pytest.mark.parametrize("score", [float("inf"), float("-inf"), float("nan")])
def test_ranked_cursor_refuses_a_score_that_cannot_be_ordered(score):
    with pytest.raises(ValueError) as caught:
        encode_ranked_datetime_cursor(datetime(2025, 1, 1, tzinfo=UTC), "row", score)

    assert str(caught.value) == "Ranked cursor score must be finite"
