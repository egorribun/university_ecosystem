"""Observable expiry, epoch, and usability rules for stored sessions."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta, timezone, tzinfo

import pytest

from app import models
from app.services.auth import session_policy
from app.services.auth.session_policy import (
    session_epoch_is_current,
    session_is_expired,
    session_is_usable,
)

OWNER_ID = uuid.UUID("11111111-1111-4111-8111-111111111111")
OTHER_OWNER_ID = uuid.UUID("22222222-2222-4222-8222-222222222222")
FIXED_NOW = datetime(2026, 10, 1, 12, 0, 0, tzinfo=UTC)
PLUS_THREE = timezone(timedelta(hours=3))
PLUS_TWO = timezone(timedelta(hours=2))


class _FixedDateTime(datetime):
    @classmethod
    def now(cls, tz: tzinfo | None = None) -> datetime:
        if tz is None:
            return FIXED_NOW.replace(tzinfo=None)
        return FIXED_NOW.astimezone(tz)


def _build_session(
    *,
    user_id: uuid.UUID = OWNER_ID,
    expires_at: datetime = FIXED_NOW + timedelta(hours=1),
    revoked_at: datetime | None = None,
    mfa_epoch: int | None = 3,
) -> models.ActiveSession:
    return models.ActiveSession(
        user_id=user_id,
        expires_at=expires_at,
        revoked_at=revoked_at,
        mfa_epoch=mfa_epoch,
    )


def _build_user(
    *,
    user_id: uuid.UUID = OWNER_ID,
    mfa_epoch: int | None = 3,
) -> models.User:
    return models.User(id=user_id, mfa_epoch=mfa_epoch)


def _format_expiry(instant: datetime, mode: str) -> datetime:
    if mode == "naive-utc":
        return instant.replace(tzinfo=None)
    if mode == "offset-plus-three":
        return instant.astimezone(PLUS_THREE)
    if mode == "offset-plus-two":
        return instant.astimezone(PLUS_TWO)
    return instant


@pytest.mark.parametrize(
    ("session_epoch", "user_epoch", "expected"),
    [
        (0, 0, True),
        (None, None, True),
        (None, 0, True),
        (0, None, True),
        (3, 3, True),
        (3, 4, False),
        (4, 3, False),
        (None, 1, False),
        (1, None, False),
        (0, 1, False),
    ],
)
def test_session_epoch_is_current_treats_none_as_zero_and_requires_exact_match(
    session_epoch: int | None,
    user_epoch: int | None,
    expected: bool,
) -> None:
    assert session_epoch_is_current(session_epoch, user_epoch) is expected


@pytest.mark.parametrize("zone_mode", ["aware-utc", "naive-utc", "offset-plus-three"])
@pytest.mark.parametrize(
    ("offset_microseconds", "expected"),
    [(-1, True), (0, True), (1, False)],
)
def test_session_is_expired_enforces_inclusive_boundary_across_timezones(
    zone_mode: str,
    offset_microseconds: int,
    expected: bool,
) -> None:
    expires_at = _format_expiry(
        FIXED_NOW + timedelta(microseconds=offset_microseconds), zone_mode
    )
    session = _build_session(expires_at=expires_at)

    assert session_is_expired(session, now=FIXED_NOW) is expected


@pytest.mark.parametrize("zone_mode", ["aware-utc", "naive-utc"])
@pytest.mark.parametrize(
    ("offset_microseconds", "expected"),
    [(-1, True), (0, True), (1, False)],
)
def test_session_is_expired_uses_current_utc_clock_when_now_is_omitted(
    monkeypatch: pytest.MonkeyPatch,
    zone_mode: str,
    offset_microseconds: int,
    expected: bool,
) -> None:
    monkeypatch.setattr(session_policy, "datetime", _FixedDateTime)
    expires_at = _format_expiry(
        FIXED_NOW + timedelta(microseconds=offset_microseconds), zone_mode
    )
    session = _build_session(expires_at=expires_at)

    assert session_is_expired(session) is expected


@pytest.mark.parametrize("zone_mode", ["aware-utc", "naive-utc", "offset-plus-two"])
@pytest.mark.parametrize(
    ("session_epoch", "user_epoch"),
    [(3, 3), (0, 0), (None, None), (None, 0), (0, None)],
)
def test_session_is_usable_accepts_active_matching_sessions(
    monkeypatch: pytest.MonkeyPatch,
    zone_mode: str,
    session_epoch: int | None,
    user_epoch: int | None,
) -> None:
    monkeypatch.setattr(session_policy, "datetime", _FixedDateTime)
    expires_at = _format_expiry(FIXED_NOW + timedelta(microseconds=1), zone_mode)
    session = _build_session(expires_at=expires_at, mfa_epoch=session_epoch)
    user = _build_user(mfa_epoch=user_epoch)

    assert session_is_usable(session, user) is True


def test_session_is_usable_rejects_foreign_owner_revoked_expired_or_stale_epoch(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(session_policy, "datetime", _FixedDateTime)
    valid_user = _build_user(user_id=OWNER_ID, mfa_epoch=3)
    valid_expiry = FIXED_NOW + timedelta(microseconds=1)

    assert (
        session_is_usable(
            _build_session(user_id=OTHER_OWNER_ID, expires_at=valid_expiry),
            valid_user,
        )
        is False
    )
    for revoked_at in (
        FIXED_NOW - timedelta(minutes=5),
        FIXED_NOW + timedelta(minutes=5),
    ):
        assert (
            session_is_usable(
                _build_session(expires_at=valid_expiry, revoked_at=revoked_at),
                valid_user,
            )
            is False
        )
    for expired_at in (
        FIXED_NOW,
        FIXED_NOW.replace(tzinfo=None),
        FIXED_NOW - timedelta(microseconds=1),
        (FIXED_NOW - timedelta(microseconds=1)).replace(tzinfo=None),
    ):
        assert (
            session_is_usable(_build_session(expires_at=expired_at), valid_user)
            is False
        )
    for session_epoch, user_epoch in ((1, 2), (2, 1), (None, 1), (1, None)):
        assert (
            session_is_usable(
                _build_session(expires_at=valid_expiry, mfa_epoch=session_epoch),
                _build_user(user_id=OWNER_ID, mfa_epoch=user_epoch),
            )
            is False
        )
