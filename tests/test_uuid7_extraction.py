"""Behavioral tests for UUIDv7 generation and timestamp extraction."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime

# ===========================================================================
# uuid_v7.py
# ===========================================================================
from app.utils.uuid_v7 import extract_timestamp_from_uuid_v7, generate_uuid7


class TestGenerateUuidV7:
    def test_returns_uuid_instance(self):
        result = generate_uuid7()
        assert isinstance(result, uuid.UUID)

    def test_version_is_7(self):
        result = generate_uuid7()
        assert result.version == 7

    def test_variant_is_rfc4122(self):
        """UUID variant bits should be 0b10 (RFC 4122/9562)."""
        result = generate_uuid7()
        # Variant is encoded in byte 8 (0-indexed from MSB), which sits at
        # bits 63-56 of the 128-bit integer.  Shift right 56, not 64.
        # Shifting by 64 extracts byte 7 (the version nibble region).
        variant_byte = (result.int >> 56) & 0xFF
        assert (variant_byte >> 6) == 0b10

    def test_with_explicit_datetime(self):
        dt = datetime(2025, 6, 15, 12, 0, 0, tzinfo=UTC)
        result = generate_uuid7(dt=dt)
        assert isinstance(result, uuid.UUID)
        assert result.version == 7

    def test_timestamp_roundtrip(self):
        """Timestamp extracted from UUIDv7 should be close to generation time."""
        # UUIDv7 stores timestamps at millisecond precision.  Truncate `before`
        # to the same precision so that sub-millisecond clock ticks between
        # datetime.now() and generate_uuid7() don't cause a false failure.
        from datetime import timedelta

        before = datetime.now(UTC)
        uid = generate_uuid7()
        after = datetime.now(UTC)

        extracted = extract_timestamp_from_uuid_v7(uid)
        before_ms = before - timedelta(microseconds=before.microsecond % 1000)
        assert before_ms <= extracted <= after

    def test_uniqueness(self):
        ids = {generate_uuid7() for _ in range(100)}
        assert len(ids) == 100  # all unique

    def test_temporal_ordering(self):
        """UUIDs generated later should have greater integer values (monotone)."""
        import time

        uid1 = generate_uuid7()
        time.sleep(0.002)  # 2ms gap
        uid2 = generate_uuid7()
        # Compare the timestamp portion (top 48 bits)
        ts1 = uid1.int >> 80
        ts2 = uid2.int >> 80
        assert ts2 >= ts1  # ms-level monotone


class TestExtractTimestampFromUuidV7:
    def test_from_uuid_object(self):
        dt = datetime(2025, 6, 1, 0, 0, 0, tzinfo=UTC)
        uid = generate_uuid7(dt=dt)
        extracted = extract_timestamp_from_uuid_v7(uid)
        # Should be within 1 second of the original (ms precision)
        diff = abs((extracted - dt).total_seconds())
        assert diff < 1.0

    def test_from_string(self):
        uid = generate_uuid7()
        uid_str = str(uid)
        extracted = extract_timestamp_from_uuid_v7(uid_str)
        assert isinstance(extracted, datetime)
        assert extracted.tzinfo == UTC

    def test_timezone_aware(self):
        uid = generate_uuid7()
        extracted = extract_timestamp_from_uuid_v7(uid)
        assert extracted.tzinfo is not None
