"""Devices that have signed in to an account, remembered by a cookie (ADR-063).

A mark lifts only the delay that guessing from other addresses puts on the whole
account. The lock of one e-mail and address applies to a known device like to
anyone, and the password is still required.
"""

from __future__ import annotations

import hashlib
import secrets
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Literal, NamedTuple, cast
from uuid import UUID

from sqlalchemy import delete, select, update
from sqlalchemy.exc import SQLAlchemyError

import app.core.config
from app.core.logging import get_logger
from app.models import KnownLoginDevice, User

if TYPE_CHECKING:
    from fastapi import Request, Response

    from app.core.protocols import AsyncDatabaseSession
    from app.schemas.dtos import UserAuthDTO, UserDTO

logger = get_logger(__name__)

COOKIE_NAME = "known_device"
# A mark not used for a sign-in in this time is forgotten.
LIFETIME = timedelta(days=90)
# A sign-in beyond this many marks of one account drops the oldest.
MARKS_PER_ACCOUNT = 5
# A mark presented with this many wrong passwords is deleted.
FAILURES_PER_MARK = 10
_TOKEN_BYTES = 32
# Longer cookie values were not issued here and are not read.
_MAX_TOKEN_LENGTH = 64
_NO_ACCOUNT = UUID(int=0)


class DeviceClaim(NamedTuple):
    """The mark a login request presents, and the account it names."""

    token: str
    user_id: UUID
    tenant_id: UUID | None
    epoch: int


def device_claim(
    user: User | UserAuthDTO | UserDTO | None, request: Request
) -> DeviceClaim:
    """Read the request's mark for ``user``; ``None`` is an unknown e-mail."""
    value = request.cookies.get(COOKIE_NAME)
    presented = (
        value if isinstance(value, str) and len(value) <= _MAX_TOKEN_LENGTH else ""
    )
    if user is None:
        # Looked up like a real account, so the two cannot be told apart.
        return DeviceClaim(presented, _NO_ACCOUNT, None, 0)
    return DeviceClaim(presented, user.id, user.tenant_id, int(user.mfa_epoch or 0))


def _digest(claim: DeviceClaim) -> str:
    """Return what is stored for a mark: bound to its account and tenant."""
    material = f"known-device\x1f{claim.tenant_id}\x1f{claim.user_id}\x1f{claim.token}"
    return hashlib.sha256(material.encode("utf-8")).hexdigest()


class KnownDevices:
    def __init__(self, db: AsyncDatabaseSession) -> None:
        self.db = db

    async def find(self, claim: DeviceClaim) -> UUID | None:
        """Return the live mark the claim holds for its account, if it has one.

        Every claim costs this one query, whether or not it carries a mark.
        """
        result = await self.db.execute(
            select(KnownLoginDevice.id).where(
                KnownLoginDevice.token_hash == _digest(claim),
                KnownLoginDevice.user_id == claim.user_id,
                KnownLoginDevice.mfa_epoch == claim.epoch,
                KnownLoginDevice.expires_at > datetime.now(UTC),
                KnownLoginDevice.failed_attempts < FAILURES_PER_MARK,
            )
        )
        return result.scalar_one_or_none()

    async def count_failure(self, mark_id: UUID) -> None:
        """Charge a wrong password to the mark and delete it at its limit."""
        await self.db.execute(
            update(KnownLoginDevice)
            .where(KnownLoginDevice.id == mark_id)
            .values(failed_attempts=KnownLoginDevice.failed_attempts + 1)
        )
        await self.db.execute(
            delete(KnownLoginDevice).where(
                KnownLoginDevice.id == mark_id,
                KnownLoginDevice.failed_attempts >= FAILURES_PER_MARK,
            )
        )

    async def remember(self, claim: DeviceClaim, response: Response) -> None:
        """Give the device a new mark after a completed sign-in.

        The mark it presented is replaced, so an old copy of the cookie is worth
        nothing. A database failure here leaves the sign-in as it is.
        """
        token = secrets.token_urlsafe(_TOKEN_BYTES)
        try:
            await self._replace(claim, claim._replace(token=token))
        except SQLAlchemyError as exc:
            await self.db.rollback()
            logger.warning("known_device_not_stored", error_type=type(exc).__name__)
            return
        settings = app.core.config.settings
        response.set_cookie(
            COOKIE_NAME,
            token,
            max_age=int(LIFETIME.total_seconds()),
            path="/",
            httponly=True,
            secure=settings.cookie_secure,
            samesite=cast('Literal["lax", "strict", "none"]', settings.cookie_samesite),
        )

    async def _replace(self, presented: DeviceClaim, issued: DeviceClaim) -> None:
        now = datetime.now(UTC)
        # Sign-ins of one account take turns, so its limit of marks holds.
        await self.db.execute(
            select(User.id).where(User.id == issued.user_id).with_for_update()
        )
        await self.db.execute(
            delete(KnownLoginDevice).where(
                KnownLoginDevice.token_hash == _digest(presented)
            )
        )
        self.db.add(
            KnownLoginDevice(
                user_id=issued.user_id,
                token_hash=_digest(issued),
                mfa_epoch=issued.epoch,
                expires_at=now + LIFETIME,
                created_at=now,
            )
        )
        await self.db.flush()
        newest = (
            select(KnownLoginDevice.id)
            .where(KnownLoginDevice.user_id == issued.user_id)
            .order_by(KnownLoginDevice.created_at.desc(), KnownLoginDevice.id.desc())
            .limit(MARKS_PER_ACCOUNT)
        )
        await self.db.execute(
            delete(KnownLoginDevice).where(
                KnownLoginDevice.user_id == issued.user_id,
                KnownLoginDevice.id.not_in(newest),
            )
        )
        await self.db.commit()

    async def forget_all(self, user_id: UUID) -> None:
        """Forget every device of an account; the caller commits."""
        await self.db.execute(
            delete(KnownLoginDevice).where(KnownLoginDevice.user_id == user_id)
        )
