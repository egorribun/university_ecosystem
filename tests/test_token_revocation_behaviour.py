"""Behavioural tests for revocation tombstone TTL calculation."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest

from app.auth import revocation


class _FixedUtcAndShiftedLocalDatetime(datetime):
    """Return a deterministic UTC instant or a UTC+2 naive local instant."""

    @classmethod
    def now(cls, tz: object = None) -> datetime:
        if tz is UTC:
            return datetime(2026, 6, 15, 12, 0, 0, tzinfo=UTC)
        return datetime(2026, 6, 15, 14, 0, 0)


def test_calculate_revocation_tombstone_ttl_uses_utc_when_now_is_omitted(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(revocation, "datetime", _FixedUtcAndShiftedLocalDatetime)
    expires_at = datetime(2026, 6, 15, 12, 5, 0, tzinfo=UTC)

    assert revocation.calculate_revocation_tombstone_ttl(expires_at) == 300


def test_calculate_revocation_tombstone_ttl_handles_bounds_and_naive_timestamps() -> (
    None
):
    now = datetime(2026, 6, 15, 12, 0, 0, tzinfo=UTC)
    max_ttl = revocation.MAX_REVOCATION_TOMBSTONE_TTL_SECONDS

    assert revocation.calculate_revocation_tombstone_ttl(None, now=now) == max_ttl
    assert (
        revocation.calculate_revocation_tombstone_ttl(
            now - timedelta(seconds=10), now=now
        )
        == 1
    )
    assert (
        revocation.calculate_revocation_tombstone_ttl(
            now + timedelta(seconds=10, microseconds=1), now=now
        )
        == 11
    )
    assert (
        revocation.calculate_revocation_tombstone_ttl(now + timedelta(days=5), now=now)
        == max_ttl
    )
    naive_expiry = datetime(2026, 6, 15, 12, 2, 0)
    naive_now = datetime(2026, 6, 15, 12, 0, 0)
    assert (
        revocation.calculate_revocation_tombstone_ttl(naive_expiry, now=naive_now)
        == 120
    )
