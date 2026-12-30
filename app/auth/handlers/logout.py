"""Logout and session revocation handlers.

Extracted from auth.py for Single Responsibility Principle compliance.
"""

from __future__ import annotations

import secrets
from datetime import UTC, datetime

from dishka.integrations.fastapi import FromDishka, inject
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from redis.exceptions import RedisError
from sqlalchemy import select
from starlette import status

from app.auth.security import decode_token
from app.core.logging import get_logger
from app.core.protocols import AsyncDatabaseSession
from app.core.ratelimit import sensitive_route_limit
from app.models import ActiveSession
from app.services.audit_service import AuditService
from app.services.auth.login_service import LoginService

logger = get_logger(__name__)

router = APIRouter()

# ``"cookies"`` is left out on purpose: it would also delete the HttpOnly
# ``trusted_device`` cookie, the only client half of the "trust this device" MFA
# skip. A trusted device is meant to outlive a sign-out for its full lifetime
# (``TRUSTED_DEVICE_EXPIRE_DAYS``); the server revokes it when the credentials
# change, not on logout. The session and CSRF cookies are replaced explicitly.
_CLEAR_SITE_DATA = '"cache", "storage"'


@router.post(
    "/logout",
    status_code=status.HTTP_200_OK,
    dependencies=[Depends(sensitive_route_limit())],
)
@inject
async def logout(
    response: Response,
    request: Request,
    db: FromDishka[AsyncDatabaseSession],
    audit: FromDishka[AuditService],
) -> dict[str, str]:
    """Terminate the client session.

    Revokes the current session in the database and clears all
    authentication-related cookies. Also sets Clear-Site-Data header
    to ensure browser removes cached data.
    """
    # The browser drops its credentials even when server revocation fails.
    LoginService.clear_access_token_cookie(response)
    from app.core.csrf import signal_csrf_rotation

    signal_csrf_rotation(request, session_id="")

    raw_token = request.cookies.get("access_token_v2")
    if not raw_token:
        auth_header = request.headers.get("Authorization", "")
        # RFC 9110: the scheme name is case-insensitive.
        if auth_header.lower().startswith("bearer "):
            raw_token = auth_header[7:].strip()

    payload = decode_token(raw_token) if raw_token else None
    jti = payload.get("jti") if payload else None
    if jti:
        session_expires_at: datetime | None = None
        result = await db.execute(select(ActiveSession).where(ActiveSession.jti == jti))
        session = result.scalars().first()
        if session:
            session_expires_at = session.expires_at
            now = datetime.now(UTC)
            session.revoked_at = session.revoked_at or now
            # Rotate signing key to invalidate any tokens derived from this session
            session.signing_key = secrets.token_urlsafe(32)
        # Write the fail-closed cross-service tombstone before committing the
        # database state. A partial Redis failure can then never produce a
        # durable DB revocation that edge services interpret as active.
        from app.services.auth.redis_session import RedisSessionService

        redis_service = RedisSessionService()
        try:
            await redis_service.revoke_session(jti, expires_at=session_expires_at)
        except (RedisError, RuntimeError, OSError) as exc:
            if session:
                await db.rollback()
            # Fail closed: the session stays active until its tombstone is
            # written, so report the outage instead of claiming a sign-out.
            logger.warning(
                "Logout session revocation unavailable",
                error_type=type(exc).__name__,
            )
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail={
                    "error": "session_revocation_unavailable",
                    "message": "Session revocation temporarily unavailable",
                },
                # Only the credential cookie goes with the error: wiping the
                # browser's storage and caches is the signal of a completed
                # sign-out, which the client treats differently from a failed
                # one. An exception carries one value per header name, so the
                # access cookie must stay the only cookie this handler deletes.
                headers={"set-cookie": response.headers["set-cookie"]},
            ) from None

        if session:
            await db.commit()

            audit.log(
                "auth.logout.revoked",
                request,
                user_id=session.user_id,
                reason="user_initiated",
            )

    response.headers["Clear-Site-Data"] = _CLEAR_SITE_DATA
    return {"message": "Logged out successfully"}


__all__ = ["router"]
