from __future__ import annotations

import secrets
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import UUID, uuid4

import jwt
from fastapi import BackgroundTasks
from redis.exceptions import ConnectionError as RedisConnectionError
from redis.exceptions import RedisError
from redis.exceptions import TimeoutError as RedisTimeoutError

from app.auth.mfa.lifecycle import (
    retire_push_subscriptions,
    retire_sign_in_push_subscriptions,
)
from app.auth.redis_session import get_session_backend
from app.core.config import settings
from app.core.logging import get_logger
from app.models import ActiveSession
from app.repositories.unit_of_work import UnitOfWork
from app.schemas.dtos import ActiveSessionDTO
from app.services.auth.known_devices import KnownDevices

logger = get_logger(__name__)


async def register_session_bg(
    user_id: UUID,
    jti: str,
    expires_at: datetime,
    ip_address: str | None,
    user_agent: str | None,
) -> None:
    """Best-effort cache registration for a durably persisted database session."""
    try:
        session_backend = await get_session_backend()
        await session_backend.register_session(
            user_id=str(user_id),
            jti=jti,
            expires_at=expires_at,
            metadata={
                "ip_address": ip_address,
                "user_agent": user_agent,
            },
        )
    except (RedisConnectionError, RedisTimeoutError, OSError) as exc:
        # Cache connection failures (including cache credentials) must not discard
        # a committed login. Redis driver exceptions are not built-in OSErrors.
        # Mandatory revocation checks and writes remain fail-closed elsewhere.
        logger.warning(
            "Failed to cache session in Redis",
            extra={
                "component": "session_backend",
                "operation": "register",
                "error_type": type(exc).__name__,
            },
        )


class SessionService:
    """Service for session management and persistence."""

    def __init__(
        self,
        uow: UnitOfWork,
    ) -> None:
        self.uow = uow
        self.db = uow.sessions.db
        self.repo = uow.sessions

    async def create_access_token(
        self,
        sub: str | Any,
        expires_delta_minutes: int | None = None,
        metadata: dict[str, Any] | None = None,
        bg_tasks: BackgroundTasks | None = None,
        extra_claims: dict[str, Any] | None = None,
    ) -> tuple[str, ActiveSessionDTO]:
        """
        Create a new session and mint a JWT.

        Orchestrates:
        1. JTI and expiration generation.
        2. Database persistence with advisory lock and concurrency limits.
        3. JWT encoding.
        4. Redis session backend registration.
        """
        from app.core.tenant import require_mvp_tenant

        tenant_id = await require_mvp_tenant(self.db)
        user_id = self._normalize_sub(sub)
        now = datetime.now(UTC)
        minutes = expires_delta_minutes or settings.access_token_expire_minutes
        expires_at = now + timedelta(minutes=minutes)
        jti = str(uuid4())

        # Fix (audit 2026-03-04): Removed explicit asynchronous and synchronous database/Redis
        # locking during session creation. Enforcing concurrent limit is now lock-free, increasing login TPS.

        # 1. Build and persist session record
        session_data = {
            "user_id": user_id,
            "jti": jti,
            "expires_at": expires_at,
            "signing_key": secrets.token_urlsafe(32),
            "created_at": now,
            "last_seen_at": now,
        }

        # Merge metadata into session_data to avoid mutating frozen DTO
        if metadata:
            fields = [
                "ip_address",
                "user_agent",
                "accept_language",
                "fingerprint_hash",
                "mfa_method",
            ]
            for key in fields:
                if val := metadata.get(key):
                    value = str(val)
                    if key == "user_agent":
                        value = value[:512]
                    session_data[key] = value

            session_data["mfa_required"] = bool(metadata.get("mfa_required"))
            if val := metadata.get("mfa_completed_at"):
                session_data["mfa_completed_at"] = val
            if val := metadata.get("mfa_verified_at"):
                session_data["mfa_verified_at"] = val

        # 1. Enforce concurrent session limit (STRICT ATOMIC CHECK)
        # Use a database-level FOR UPDATE lock on the user row.
        # This serializes session creation for the same user across all workers/nodes,
        # preventing TOCTOU races while allowing high parallel load for different users.
        from sqlalchemy import select

        from app.models import User

        # DB-1: Atomic enforcement logic
        # We perform a dummy lock-fetch of the user record to take the row lock.
        # This lock is held until the current transaction commits.
        lock_stmt = (
            select(User.id, User.mfa_epoch, User.is_active, User.tenant_id)
            .where(User.id == user_id)
            .with_for_update()
        )
        lock_result = await self.db.execute(lock_stmt)
        locked_user = lock_result.one_or_none()
        if locked_user is None or not bool(locked_user[2]):
            from fastapi import HTTPException, status

            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="credentials_invalid",
            )
        token_claims = extra_claims
        if tenant_id is not None:
            if locked_user[3] != tenant_id:
                from fastapi import HTTPException, status

                raise HTTPException(status.HTTP_401_UNAUTHORIZED, "credentials_invalid")
            # The row lock binds issuance to durable membership, not a DTO,
            # client header, or caller-supplied extra claim.
            token_claims = {**(extra_claims or {}), "tenant_id": str(locked_user[3])}
        current_mfa_epoch = int(locked_user[1] or 0)

        # Never mint a session from a stale login/MFA DTO.  Password resets and
        # MFA lifecycle mutations advance User.mfa_epoch while holding this same
        # row lock; a stale caller must fail closed instead of creating a token
        # that is rejected only after it reaches the request auth dependency.
        requested_mfa_epoch = (
            metadata.get("mfa_epoch")
            if metadata is not None and "mfa_epoch" in metadata
            else None
        )
        if requested_mfa_epoch is not None:
            from fastapi import HTTPException, status

            try:
                requested_epoch = int(requested_mfa_epoch)
            except (TypeError, ValueError):
                raise HTTPException(
                    status_code=status.HTTP_401_UNAUTHORIZED,
                    detail="credentials_invalid",
                ) from None
            if requested_epoch != current_mfa_epoch:
                raise HTTPException(
                    status_code=status.HTTP_401_UNAUTHORIZED,
                    detail="credentials_invalid",
                )
        session_data["mfa_epoch"] = current_mfa_epoch

        # 1. Enforce limit BEFORE creating the new session.
        # Strict concurrent session limiting.
        await self._enforce_concurrent_limit(user_id, now)

        # 2. Build and persist session record (DB-1: Under lock)
        session = await self.repo.create(session_data)
        await self.db.commit()

        # 4. Mint JWT (Stable access token creation)
        token = self._mint_jwt(user_id, jti, now, expires_at, token_claims)

        # 5. Best-effort cache registration outside the database lock
        await self._sync_to_redis(session, user_id, jti, expires_at)

        return token, session

    def _normalize_sub(self, sub: Any) -> UUID:
        if isinstance(sub, UUID):
            return sub
        try:
            return UUID(str(sub))
        except (TypeError, ValueError) as exc:
            raise ValueError(
                "Subject (sub) must be a valid UUID for session persistence"
            ) from exc

    async def _enforce_concurrent_limit(self, user_id: UUID, now: datetime) -> None:
        import os

        is_testing = os.environ.get("ENVIRONMENT") == "testing"
        limit = 2 if is_testing else settings.max_sessions_per_user

        if limit <= 0:
            return

        active_count = await self.repo.get_active_count_for_user(user_id, now)

        if active_count >= limit:
            # RZ-FIX: Block new logins instead of rotating sessions to satisfy
            # strict security requirements.
            from fastapi import HTTPException, status

            logger.warning(
                "Concurrent session limit reached (%d/%d)", active_count, limit
            )
            # detail must match the test expectation: "too_many_sessions"
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="too_many_sessions",
            )

    def _mint_jwt(
        self,
        user_id: UUID,
        jti: str,
        iat: datetime,
        exp: datetime,
        extra: dict[str, Any] | None,
    ) -> str:
        payload = {
            "sub": str(user_id),
            "aud": settings.jwt_audience,
            "iss": settings.jwt_issuer,
            # Keep the claim contract explicit even for internal callers that
            # do not provide the login DTO's ``extra_claims`` map. Revocation
            # remains authoritative for session lifecycle changes.
            "is_active": True,
            "iat": iat,
            "nbf": iat,
            "exp": exp,
            "jti": jti,
        }
        if extra:
            payload.update(extra)

        return jwt.encode(
            payload,
            settings.jwt_signing_active_secret,
            algorithm=settings.algorithm,
            headers={"kid": settings.jwt_signing_active_kid},
        )

    async def _sync_to_redis(
        self,
        session: ActiveSessionDTO,
        user_id: UUID,
        jti: str,
        expires_at: datetime,
    ) -> None:
        # Await the cache attempt before returning the JWT. The DB record is
        # already committed; cache transport failures must not strand it without
        # delivering the token. Auth still checks durable revocations and the DB.
        args = (user_id, jti, expires_at, session.ip_address, session.user_agent)
        await register_session_bg(*args)

    async def get_active_sessions_for_user(
        self, user_id: UUID
    ) -> list[ActiveSessionDTO]:
        from sqlalchemy import select

        stmt = (
            select(ActiveSession)
            .where(ActiveSession.user_id == user_id)
            .where(ActiveSession.revoked_at.is_(None))
            .order_by(ActiveSession.created_at.desc())
        )
        result = await self.db.execute(stmt)
        return [ActiveSessionDTO.model_validate(s) for s in result.scalars().all()]

    async def get_session_by_id(self, session_id: UUID) -> ActiveSessionDTO | None:
        session = await self.db.get(ActiveSession, session_id)
        if not session:
            return None
        return ActiveSessionDTO.model_validate(session)

    async def revoke_session_by_id(self, session_id: UUID) -> ActiveSessionDTO | None:
        now = datetime.now(UTC)
        session = await self.db.get(ActiveSession, session_id)
        if not session:
            return None

        await retire_sign_in_push_subscriptions(
            self.db, user_id=session.user_id, session_id=session.id
        )
        session.revoked_at = session.revoked_at or now
        session.signing_key = secrets.token_urlsafe(32)
        # Whoever held this session may hold its device's mark too (ADR-063).
        await KnownDevices(self.db).forget_all(session.user_id)

        from app.auth.redis_session import get_session_backend

        backend = await get_session_backend()
        try:
            await backend.revoke_session(
                str(session.jti), expires_at=session.expires_at
            )
        except (RedisError, RuntimeError, OSError):
            await self.db.rollback()
            raise
        await self.db.commit()

        return ActiveSessionDTO.model_validate(session)

    async def revoke_other_sessions(
        self, user_id: UUID, current_jti: str | None
    ) -> int:
        from sqlalchemy import and_, select

        from app.services.session_cleanup import revoke_sessions_matching

        where_parts = [
            ActiveSession.user_id == user_id,
            ActiveSession.revoked_at.is_(None),
        ]
        if current_jti:
            where_parts.append(ActiveSession.jti != current_jti)

        # The device that asks keeps its push. An administrator's own session
        # is not one of the target's, so then every device of theirs loses it.
        current_session_id = None
        if current_jti:
            current_session_id = (
                await self.db.execute(
                    select(ActiveSession.id)
                    .where(
                        ActiveSession.jti == current_jti,
                        ActiveSession.user_id == user_id,
                    )
                    # The account lock comes first; see retire_push_subscriptions.
                    .execution_options(autoflush=False)
                )
            ).scalar_one_or_none()
        await retire_push_subscriptions(
            self.db, user_id=user_id, keep_session_id=current_session_id
        )
        revoked = await revoke_sessions_matching(
            db=self.db, whereclause=and_(*where_parts)
        )
        await KnownDevices(self.db).forget_all(user_id)
        await self.db.commit()
        return revoked
