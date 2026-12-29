"""Behavioral tests for UUIDv7 generation."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from types import SimpleNamespace

import pytest

from app.utils import uuid_v7
from app.utils.uuid_v7 import generate_uuid7


class TestGenerateUuidV7:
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
        """Top 48 bits of UUIDv7 should match generation time in milliseconds."""
        before = datetime.now(UTC)
        uid = generate_uuid7()
        after = datetime.now(UTC)

        assert (
            int(before.timestamp() * 1000)
            <= (uid.int >> 80)
            <= int(after.timestamp() * 1000)
        )

    def test_uniqueness(self):
        ids = {generate_uuid7() for _ in range(100)}
        assert len(ids) == 100  # all unique

    def test_temporal_ordering(self, monkeypatch: pytest.MonkeyPatch) -> None:
        """A later millisecond gives a greater UUID, whatever the random bits."""
        clock = iter((1_750_000_000.25, 1_750_000_000.5))
        # The largest random bits first and the smallest second, so that only
        # the time can order the two.
        randomness = iter((b"\xff" * 10, bytes(10)))
        monkeypatch.setattr(uuid_v7, "time", SimpleNamespace(time=lambda: next(clock)))
        monkeypatch.setattr(
            uuid_v7, "os", SimpleNamespace(urandom=lambda _size: next(randomness))
        )

        uid1 = generate_uuid7()
        uid2 = generate_uuid7()

        # The top 48 bits are the timestamp in milliseconds.
        assert uid1.int >> 80 == 1_750_000_000_250
        assert uid2.int >> 80 == 1_750_000_000_500
        assert uid2 > uid1
