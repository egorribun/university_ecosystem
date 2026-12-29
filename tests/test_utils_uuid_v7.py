"""Unit tests for app/utils/uuid_v7.py.

Tests RFC 9562 UUID v7 generation without any database or HTTP fixtures.
"""

from __future__ import annotations

import uuid
from datetime import UTC, datetime

import app.utils.uuid_v7 as uuid_v7
from app.utils.uuid_v7 import generate_uuid7


class TestGenerateUuid7:
    """Tests for generate_uuid7()."""

    def test_variant_is_rfc4122(self) -> None:
        # RFC 4122 variant: the two most significant bits of octet 8 must be 10xx
        # uuid.UUID.variant returns 'specified in RFC 4122' for that case.
        result = generate_uuid7()
        assert result.variant == uuid.RFC_4122

    def test_uniqueness_across_calls(self) -> None:
        uuids = {generate_uuid7() for _ in range(100)}
        assert len(uuids) == 100

    def test_accepts_explicit_datetime(self) -> None:
        dt = datetime(2025, 6, 15, 10, 0, 0, tzinfo=UTC)
        result = generate_uuid7(dt)
        assert isinstance(result, uuid.UUID)
        assert result.version == 7

    def test_timestamp_embedded_matches_provided_datetime(self) -> None:
        """The leading 48 bits should encode the supplied millisecond timestamp."""
        dt = datetime(2025, 6, 15, 10, 0, 0, tzinfo=UTC)
        result = generate_uuid7(dt)
        assert result.int >> 80 == int(dt.timestamp() * 1000)

    def test_uuid_without_explicit_dt_is_close_to_now(self) -> None:
        before_ms = int(datetime.now(tz=UTC).timestamp() * 1000)
        result = generate_uuid7()
        after_ms = int(datetime.now(tz=UTC).timestamp() * 1000)
        assert before_ms - 1000 <= (result.int >> 80) <= after_ms + 1000

    def test_str_representation_is_valid_uuid(self) -> None:
        result = generate_uuid7()
        # Should not raise
        parsed = uuid.UUID(str(result))
        assert parsed == result


def test_extract_timestamp_helper_is_removed() -> None:
    assert not hasattr(uuid_v7, "extract_timestamp_from_uuid_v7")
