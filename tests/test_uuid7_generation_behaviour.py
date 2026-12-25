"""Behavioural tests for RFC 9562 UUIDv7 generation and timestamp extraction."""

from __future__ import annotations

import os
import time
import uuid
from datetime import UTC, datetime

import pytest

from app.utils.uuid_v7 import extract_timestamp_from_uuid_v7, generate_uuid7


def test_generate_uuid7_uses_current_utc_time_and_rfc9562_fields() -> None:
    before_ms = int(time.time() * 1000)
    first = generate_uuid7()
    second = generate_uuid7()
    after_ms = int(time.time() * 1000)

    assert first != second
    assert first.version == 7
    assert first.variant == uuid.RFC_4122
    extracted_ms = int(extract_timestamp_from_uuid_v7(first).timestamp() * 1000)
    assert before_ms <= extracted_ms <= after_ms


def test_generate_uuid7_matches_exact_bit_layout_for_explicit_timestamp(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fixed_dt = datetime(2025, 6, 15, 12, 30, 45, 123000, tzinfo=UTC)
    fixed_random = bytes([0xA5, 0x12, 0xD3, 0x45, 0x67, 0x89, 0xAB, 0xCD, 0xEF, 0x01])
    monkeypatch.setattr(os, "urandom", lambda count: fixed_random[:count])

    generated = generate_uuid7(fixed_dt)

    # 1749990645123 == 0x019773921d83; version nibble 0x7 + 0x5; variant bits 0b10 + 0x13.
    assert str(generated) == "01977392-1d83-7512-9345-6789abcdef01"
    assert generated.version == 7
    assert generated.variant == uuid.RFC_4122
    assert extract_timestamp_from_uuid_v7(generated) == fixed_dt
    assert extract_timestamp_from_uuid_v7(str(generated)) == fixed_dt
