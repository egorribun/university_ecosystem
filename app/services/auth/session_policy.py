"""Single source of truth for "is this stored session still valid?".

REST (``app/api/deps/auth.py``) loads the session its own way and applies the
policy here. Any other path that accepts a stored session must apply it too:
when each path checked for itself, a session minted before an MFA change
stayed valid on some of them.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from typing import Protocol

    class _SessionLike(Protocol):
        @property
        def user_id(self) -> object: ...
        @property
        def expires_at(self) -> datetime: ...
        @property
        def revoked_at(self) -> datetime | None: ...
        @property
        def mfa_epoch(self) -> int | None: ...

    class _UserLike(Protocol):
        @property
        def id(self) -> object: ...
        @property
        def mfa_epoch(self) -> int | None: ...


def session_epoch_is_current(session_epoch: int | None, user_epoch: int | None) -> bool:
    """Compare stored epochs, treating legacy unset values as epoch zero."""
    return int(session_epoch or 0) == int(user_epoch or 0)


def session_is_expired(session: _SessionLike, now: datetime | None = None) -> bool:
    expires_at = session.expires_at
    if expires_at.tzinfo is None:
        expires_at = expires_at.replace(tzinfo=UTC)
    return expires_at <= (now or datetime.now(UTC))


def session_is_usable(session: _SessionLike, user: _UserLike) -> bool:
    """Ownership, revocation, expiry and MFA-epoch checks in one place."""
    return (
        session.user_id == user.id
        and session.revoked_at is None
        and not session_is_expired(session)
        and session_epoch_is_current(session.mfa_epoch, user.mfa_epoch)
    )
